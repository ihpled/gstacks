import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import St from 'gi://St';

const MAX_CACHE_ENTRIES = 240;
const DIRECT_IMAGE_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_PRELOAD_CONCURRENCY = 2;
// Transparent texel bleed around cached thumbnails so rotated quads filter smoothly
// against alpha=0 across mipmap levels without OpenGL polygon-edge stair-stepping.
const THUMB_BLEED_PX = 4;

const DIRECT_IMAGE_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/bmp',
    'image/x-bmp',
    'image/svg+xml',
    'image/tiff',
]);

const THUMBNAILER_MIMES_PREFIXES = [
    'image/',
    'video/',
];

const THUMBNAILER_EXACT_MIMES = new Set([
    'application/pdf',
    'application/postscript',
    'application/epub+zip',
    'application/vnd.oasis.opendocument.text',
    'application/vnd.oasis.opendocument.presentation',
    'application/vnd.oasis.opendocument.spreadsheet',
]);

const THUMBNAILER_BUS_NAME = 'org.freedesktop.thumbnails.Thumbnailer1';
const THUMBNAILER_OBJECT_PATH = '/org/freedesktop/thumbnails/Thumbnailer1';
const THUMBNAILER_IFACE_XML = `
<node>
  <interface name="org.freedesktop.thumbnails.Thumbnailer1">
    <method name="Queue">
      <arg type="as" name="uris" direction="in"/>
      <arg type="as" name="mime_types" direction="in"/>
      <arg type="s" name="flavor" direction="in"/>
      <arg type="s" name="scheduler" direction="in"/>
      <arg type="u" name="handle_to_unqueue" direction="in"/>
      <arg type="u" name="handle" direction="out"/>
    </method>
    <signal name="Ready">
      <arg type="u" name="handle"/>
      <arg type="as" name="uris"/>
    </signal>
  </interface>
</node>`;

const ThumbnailerProxy = Gio.DBusProxy.makeProxyWrapper(THUMBNAILER_IFACE_XML);

function readStreamAsync(file, cancellable, priority = GLib.PRIORITY_DEFAULT) {
    return new Promise((resolve, reject) => {
        file.read_async(priority, cancellable, (src, res) => {
            try {
                resolve(src.read_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function pixbufFromStreamAtScaleAsync(stream, width, height, cancellable) {
    return new Promise((resolve, reject) => {
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            stream,
            width,
            height,
            true,
            cancellable,
            (_src, res) => {
                try {
                    resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function closeStreamAsync(stream, priority = GLib.PRIORITY_DEFAULT) {
    return new Promise(resolve => {
        stream.close_async(priority, null, (src, res) => {
            try {
                src.close_finish(res);
            } catch (_e) {
                // Ignore close errors
            }
            resolve();
        });
    });
}

function getBucketSize(targetSize) {
    const size = Math.round(targetSize || 64);
    if (size <= 128)
        return 128;
    return Math.min(512, Math.ceil(size / 128) * 128);
}

/**
 * Pads a GdkPixbuf with transparent texels (and optional anti-aliased rounded
 * corners) so rotated GPU quads never clip opaque edges without MSAA.
 */
function prepareThumbnailBytes(pixbuf, pad, rounded) {
    const w = pixbuf.get_width();
    const h = pixbuf.get_height();

    if (pad <= 0 && !rounded) {
        return {
            width: w,
            height: h,
            rowstride: pixbuf.get_rowstride(),
            pixelFormat: pixbuf.get_has_alpha()
                ? Cogl.PixelFormat.RGBA_8888
                : Cogl.PixelFormat.RGB_888,
            pixelBytes: pixbuf.read_pixel_bytes(),
        };
    }

    const outW = w + pad * 2;
    const outH = h + pad * 2;
    const dst = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, outW, outH);
    dst.fill(0x00000000);
    pixbuf.copy_area(0, 0, w, h, dst, pad, pad);

    const rowstride = dst.get_rowstride();
    let pixelBytes = dst.read_pixel_bytes();

    if (rounded) {
        const r = Math.min(12, Math.round(Math.min(w, h) * 0.08));
        if (r >= 2 && w >= r * 2 + 2 && h >= r * 2 + 2) {
            const raw = pixelBytes.toArray();
            const limit = Math.ceil(r + 1);

            const maskCorner = (xStart, yStart, cx, cy, isLeft, isTop) => {
                for (let dy = 0; dy < limit; dy++) {
                    const py = yStart + dy;
                    const fy = (py + 0.5) - cy;
                    if (isTop ? fy >= 0 : fy <= 0)
                        continue;
                    const rowOff = py * rowstride;
                    for (let dx = 0; dx < limit; dx++) {
                        const px = xStart + dx;
                        const fx = (px + 0.5) - cx;
                        if (isLeft ? fx >= 0 : fx <= 0)
                            continue;
                        const dist = Math.hypot(fx, fy);
                        if (dist > r - 0.5) {
                            const cov = Math.max(0, Math.min(1, r + 0.5 - dist));
                            const idx = rowOff + px * 4 + 3;
                            raw[idx] = Math.round(raw[idx] * cov);
                        }
                    }
                }
            };

            maskCorner(pad, pad, pad + r, pad + r, true, true);
            maskCorner(pad + w - limit, pad, pad + w - r, pad + r, false, true);
            maskCorner(pad, pad + h - limit, pad + r, pad + h - r, true, false);
            maskCorner(pad + w - limit, pad + h - limit, pad + w - r, pad + h - r, false, false);

            pixelBytes = new GLib.Bytes(raw);
        }
    }

    return {
        width: outW,
        height: outH,
        rowstride,
        pixelFormat: Cogl.PixelFormat.RGBA_8888,
        pixelBytes,
    };
}

/**
 * Converts a GdkPixbuf into a GPU-backed St.ImageContent across GNOME 45–51.
 */
export function createImageContentFromPixbuf(pixbuf, { pad = 0, rounded = false } = {}) {
    if (!pixbuf)
        return null;

    const { width, height, rowstride, pixelFormat, pixelBytes } =
        prepareThumbnailBytes(pixbuf, pad, rounded);

    const imageContent = new St.ImageContent({
        preferred_width: width,
        preferred_height: height,
    });

    try {
        // GNOME 48+ requires CoglContext as 1st argument to set_bytes()
        if (St.ImageContent.prototype.set_bytes.length >= 6) {
            const coglContext = global.stage.context?.get_backend?.()?.get_cogl_context?.()
                ?? global.stage.get_context?.()?.get_backend?.()?.get_cogl_context?.();
            if (!coglContext)
                return null;
            imageContent.set_bytes(coglContext, pixelBytes, pixelFormat, width, height, rowstride);
        } else {
            imageContent.set_bytes(pixelBytes, pixelFormat, width, height, rowstride);
        }
    } catch (e) {
        console.error('[GStacks] Failed to create St.ImageContent:', e);
        return null;
    }

    return imageContent;
}

export function isThumbnailable(entry) {
    if (!entry || entry.isDir || !entry.contentType)
        return false;

    if (THUMBNAILER_EXACT_MIMES.has(entry.contentType))
        return true;

    return THUMBNAILER_MIMES_PREFIXES.some(p => entry.contentType.startsWith(p));
}

function isDirectImage(entry) {
    if (!entry || entry.isDir || !entry.contentType)
        return false;
    if (!DIRECT_IMAGE_MIMES.has(entry.contentType))
        return false;
    return !entry.size || entry.size <= DIRECT_IMAGE_MAX_BYTES;
}

function getFreedesktopThumbnailPaths(uri) {
    const md5 = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, uri, -1);
    const cacheDir = GLib.get_user_cache_dir();
    return [
        GLib.build_filenamev([cacheDir, 'thumbnails', 'large', `${md5}.png`]),
        GLib.build_filenamev([cacheDir, 'thumbnails', 'normal', `${md5}.png`]),
    ];
}

/**
 * Async freedesktop thumbnail & image preview cache with optional D-Bus generation.
 */
export class ThumbnailCache {
    constructor() {
        this._cache = new Map();
        this._inFlight = new Map();
        this._pendingReady = new Map(); // uri -> Set<callback>
        this._queueBatch = new Map();   // uri -> { mime, scheduler }
        this._queueTimerId = 0;
        this._preloadCancellables = new Set();
        this._preloadIdleIds = new Set();
        this._proxy = null;
        this._proxyCancellable = new Gio.Cancellable();
        this._readySignalId = 0;
        this._destroyed = false;

        this._initThumbnailerProxy();
    }

    _initThumbnailerProxy() {
        try {
            new ThumbnailerProxy(
                Gio.DBus.session,
                THUMBNAILER_BUS_NAME,
                THUMBNAILER_OBJECT_PATH,
                (proxy, error) => {
                    if (this._destroyed || error)
                        return;
                    this._proxy = proxy;
                    this._readySignalId = this._proxy.connectSignal('Ready', (_p, _sender, [_handle, uris]) => {
                        if (this._destroyed || !Array.isArray(uris))
                            return;
                        for (const uri of uris) {
                            const waiters = this._pendingReady.get(uri);
                            if (waiters) {
                                this._pendingReady.delete(uri);
                                for (const cb of waiters) {
                                    try {
                                        cb();
                                    } catch (_e) {
                                        // Ignore callback error
                                    }
                                }
                            }
                        }
                    });
                },
                this._proxyCancellable
            );
        } catch (_e) {
            this._proxy = null;
        }
    }

    _cacheGet(key, mtime) {
        const hit = this._cache.get(key);
        if (!hit)
            return null;
        if (hit.mtime !== mtime) {
            this._cache.delete(key);
            return null;
        }
        // LRU touch
        this._cache.delete(key);
        this._cache.set(key, hit);
        return hit;
    }

    _cacheSet(key, value) {
        if (this._cache.has(key))
            this._cache.delete(key);
        this._cache.set(key, value);

        while (this._cache.size > MAX_CACHE_ENTRIES) {
            const oldestKey = this._cache.keys().next().value;
            this._cache.delete(oldestKey);
        }
    }

    /**
     * Synchronous cache lookup (used to render cached thumbnails without a fallback swap).
     */
    getCachedThumbnail(entry, targetSize) {
        if (this._destroyed || !isThumbnailable(entry))
            return null;

        const bucketSize = getBucketSize(targetSize);
        const key = `${entry.uri}@${bucketSize}`;
        const mtime = entry.mtime || 0;
        return this._cacheGet(key, mtime);
    }

    /**
     * Loads a scaled thumbnail as St.ImageContent asynchronously.
     * Returns `{ content, width, height }` or `null` if unavailable.
     */
    async loadThumbnail(entry, targetSize, cancellable = null, onGenerated = null, options = null) {
        if (this._destroyed || !isThumbnailable(entry))
            return null;

        const bucketSize = getBucketSize(targetSize);
        const key = `${entry.uri}@${bucketSize}`;
        const mtime = entry.mtime || 0;
        const priority = options?.priority ?? GLib.PRIORITY_DEFAULT;
        const scheduler = options?.scheduler ?? 'foreground';

        const cached = this._cacheGet(key, mtime);
        if (cached)
            return cached;

        if (this._inFlight.has(key))
            return this._inFlight.get(key);

        const promise = this._loadInternal(
            entry,
            bucketSize,
            mtime,
            key,
            cancellable,
            onGenerated,
            priority,
            scheduler
        );
        this._inFlight.set(key, promise);
        try {
            return await promise;
        } finally {
            this._inFlight.delete(key);
        }
    }

    /**
     * Proactively decodes and caches thumbnails in the background at low priority
     * with bounded concurrency so opening a stack has instant GPU-ready textures.
     */
    preloadEntries(entries, targetSize, {
        limit = 16,
        concurrency = DEFAULT_PRELOAD_CONCURRENCY,
        requestGeneration = false,
    } = {}) {
        if (this._destroyed || !Array.isArray(entries) || entries.length === 0)
            return null;

        const bucketSize = getBucketSize(targetSize);
        const queue = [];
        const slice = entries.slice(0, limit);
        for (const entry of slice) {
            if (!isThumbnailable(entry))
                continue;
            const key = `${entry.uri}@${bucketSize}`;
            if (this._cacheGet(key, entry.mtime || 0) ||
                this._inFlight.has(key) ||
                this._pendingReady.has(entry.uri))
                continue;
            queue.push(entry);
        }

        if (queue.length === 0)
            return null;

        const cancellable = new Gio.Cancellable();
        this._preloadCancellables.add(cancellable);

        let nextIdx = 0;
        const workerCount = Math.min(Math.max(1, concurrency), queue.length);

        const runWorker = async () => {
            while (!this._destroyed && !cancellable.is_cancelled()) {
                const idx = nextIdx++;
                if (idx >= queue.length)
                    break;

                const entry = queue[idx];
                const onGenerated = requestGeneration
                    ? () => {
                        if (!this._destroyed && !cancellable.is_cancelled()) {
                            this.loadThumbnail(entry, bucketSize, cancellable, null, {
                                priority: GLib.PRIORITY_LOW,
                                scheduler: 'background',
                            });
                        }
                    }
                    : null;

                await this.loadThumbnail(entry, bucketSize, cancellable, onGenerated, {
                    priority: GLib.PRIORITY_LOW,
                    scheduler: 'background',
                });

                if (!this._destroyed && !cancellable.is_cancelled())
                    await this._yieldToMainLoop(GLib.PRIORITY_LOW);
            }
        };

        Promise.all(Array.from({ length: workerCount }, () => runWorker()))
            .finally(() => {
                this._preloadCancellables.delete(cancellable);
            });

        return cancellable;
    }

    _yieldToMainLoop(priority = GLib.PRIORITY_LOW) {
        return new Promise(resolve => {
            if (this._destroyed) {
                resolve();
                return;
            }
            let idleId = 0;
            idleId = GLib.idle_add(priority, () => {
                this._preloadIdleIds.delete(idleId);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            this._preloadIdleIds.add(idleId);
        });
    }

    async _loadInternal(entry, targetSize, mtime, key, cancellable, onGenerated, priority, scheduler) {
        // 1. Check Freedesktop thumbnail cache first via fully async I/O (no sync query_exists)
        const thumbPaths = getFreedesktopThumbnailPaths(entry.uri);
        for (const thumbPath of thumbPaths) {
            if (this._destroyed || cancellable?.is_cancelled())
                return null;
            const thumbFile = Gio.File.new_for_path(thumbPath);
            const loaded = await this._decodeFile(thumbFile, targetSize, cancellable, priority);
            if (loaded) {
                const record = { ...loaded, mtime };
                this._cacheSet(key, record);
                return record;
            }
        }

        // 2. For reasonably sized local images, decode directly off-thread
        if (isDirectImage(entry) && entry.file) {
            if (this._destroyed || cancellable?.is_cancelled())
                return null;
            const loaded = await this._decodeFile(entry.file, targetSize, cancellable, priority);
            if (loaded) {
                const record = { ...loaded, mtime };
                this._cacheSet(key, record);
                return record;
            }
        }

        // 3. Otherwise ask org.freedesktop.thumbnails.Thumbnailer1 to generate it
        if (onGenerated && this._proxy && !this._destroyed) {
            this._requestGeneration(entry.uri, entry.contentType, onGenerated, scheduler);
        }

        return null;
    }

    async _decodeFile(file, targetSize, cancellable, priority = GLib.PRIORITY_DEFAULT) {
        let stream = null;
        try {
            stream = await readStreamAsync(file, cancellable, priority);
            if (this._destroyed || cancellable?.is_cancelled())
                return null;

            const pixbuf = await pixbufFromStreamAtScaleAsync(
                stream,
                targetSize,
                targetSize,
                cancellable
            );
            if (!pixbuf || this._destroyed || cancellable?.is_cancelled())
                return null;

            const content = createImageContentFromPixbuf(pixbuf, {
                pad: THUMB_BLEED_PX,
                rounded: true,
            });
            if (!content)
                return null;

            return {
                content,
                width: pixbuf.get_width(),
                height: pixbuf.get_height(),
                pad: THUMB_BLEED_PX,
            };
        } catch (_e) {
            return null;
        } finally {
            if (stream)
                await closeStreamAsync(stream, priority);
        }
    }

    _requestGeneration(uri, contentType, onGenerated, scheduler = 'foreground') {
        let set = this._pendingReady.get(uri);
        if (!set) {
            set = new Set();
            this._pendingReady.set(uri, set);
        }
        set.add(onGenerated);

        const existing = this._queueBatch.get(uri);
        const effectiveScheduler = (existing?.scheduler === 'foreground' || scheduler === 'foreground')
            ? 'foreground'
            : 'background';
        this._queueBatch.set(uri, { mime: contentType, scheduler: effectiveScheduler });
        if (this._queueTimerId)
            return;

        this._queueTimerId = GLib.timeout_add(GLib.PRIORITY_LOW, 80, () => {
            this._queueTimerId = 0;
            this._flushQueueBatch();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flushQueueBatch() {
        if (this._destroyed || !this._proxy || this._queueBatch.size === 0)
            return;

        const fgUris = [];
        const fgMimes = [];
        const bgUris = [];
        const bgMimes = [];

        for (const [uri, { mime, scheduler }] of this._queueBatch.entries()) {
            if (scheduler === 'background') {
                bgUris.push(uri);
                bgMimes.push(mime);
            } else {
                fgUris.push(uri);
                fgMimes.push(mime);
            }
        }
        this._queueBatch.clear();

        try {
            if (fgUris.length > 0)
                this._proxy.QueueRemote(fgUris, fgMimes, 'large', 'foreground', 0, () => {});
            if (bgUris.length > 0)
                this._proxy.QueueRemote(bgUris, bgMimes, 'large', 'background', 0, () => {});
        } catch (_e) {
            // Thumbnailer service not running on this system; icons remain as fallback
        }
    }

    _createThumbActor(thumb, size) {
        // Scale down proportionally so the visible image fits within `size` x `size`
        const scale = Math.min(size / thumb.width, size / thumb.height, 1);
        const pad = thumb.pad || 0;
        const drawW = Math.max(16, Math.round((thumb.width + pad * 2) * scale));
        const drawH = Math.max(16, Math.round((thumb.height + pad * 2) * scale));

        const thumbActor = new St.Widget({
            style_class: 'gstack-thumb-image',
            width: drawW,
            height: drawH,
            content: thumb.content,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
        });
        thumbActor.set_content_scaling_filters(
            Clutter.ScalingFilter.TRILINEAR,
            Clutter.ScalingFilter.LINEAR
        );
        return thumbActor;
    }

    /**
     * Helper that builds an St.Widget displaying a cached thumbnail immediately
     * (zero fallback icon or layout swap), or an icon that swaps asynchronously.
     */
    createPreviewWidget(entry, size, showThumbnails, cancellable) {
        const container = new St.Bin({
            style_class: 'gstack-preview-frame',
            width: size,
            height: size,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        if (showThumbnails && isThumbnailable(entry)) {
            const cached = this.getCachedThumbnail(entry, size);
            if (cached) {
                container.set_child(this._createThumbActor(cached, size));
                return container;
            }
        }

        const fallbackIcon = new St.Icon({
            gicon: entry.icon,
            icon_size: Math.round(size * 0.82),
            style_class: 'gstack-fallback-icon',
        });
        container.set_child(fallbackIcon);

        if (!showThumbnails || !isThumbnailable(entry))
            return container;

        let alive = true;
        container.connect('destroy', () => {
            alive = false;
        });

        const applyThumb = async () => {
            const thumb = await this.loadThumbnail(
                entry,
                size,
                cancellable,
                () => {
                    if (alive && !this._destroyed)
                        applyThumb();
                }
            );
            if (!thumb || !alive || this._destroyed)
                return;

            container.set_child(this._createThumbActor(thumb, size));
        };

        applyThumb();
        return container;
    }

    destroy() {
        this._destroyed = true;
        if (this._proxyCancellable) {
            this._proxyCancellable.cancel();
            this._proxyCancellable = null;
        }
        for (const idleId of this._preloadIdleIds) {
            try {
                GLib.Source.remove(idleId);
            } catch (_e) {
                // Ignore
            }
        }
        this._preloadIdleIds.clear();
        for (const cancellable of this._preloadCancellables) {
            try {
                cancellable.cancel();
            } catch (_e) {
                // Ignore
            }
        }
        this._preloadCancellables.clear();
        if (this._queueTimerId) {
            GLib.Source.remove(this._queueTimerId);
            this._queueTimerId = 0;
        }
        if (this._proxy && this._readySignalId) {
            this._proxy.disconnectSignal(this._readySignalId);
            this._readySignalId = 0;
        }
        this._proxy = null;
        this._queueBatch.clear();
        this._pendingReady.clear();
        this._inFlight.clear();
        this._cache.clear();
    }
}
