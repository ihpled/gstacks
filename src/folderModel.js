import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import { expandPath } from './stackConfig.js';

const QUERY_ATTRS = [
    'standard::name',
    'standard::display-name',
    'standard::type',
    'standard::is-hidden',
    'standard::is-backup',
    'standard::content-type',
    'standard::icon',
    'standard::size',
    'time::modified',
    'time::created',
    'time::changed',
].join(',');

const DEBOUNCE_MS = 160;
const BATCH_SIZE = 64;

function queryInfoAsync(file, attrs, cancellable) {
    return new Promise((resolve, reject) => {
        file.query_info_async(
            attrs,
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                try {
                    resolve(src.query_info_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function enumerateChildrenAsync(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.enumerate_children_async(
            QUERY_ATTRS,
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                try {
                    resolve(src.enumerate_children_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function nextFilesAsync(enumerator, count, cancellable) {
    return new Promise((resolve, reject) => {
        enumerator.next_files_async(
            count,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                try {
                    resolve(src.next_files_finish(res));
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function closeEnumeratorAsync(enumerator) {
    return new Promise(resolve => {
        enumerator.close_async(GLib.PRIORITY_DEFAULT, null, (src, res) => {
            try {
                src.close_finish(res);
            } catch (_e) {
                // Ignore close errors
            }
            resolve();
        });
    });
}

function getTimeAttr(info, attr) {
    if (!info.has_attribute(attr))
        return 0;
    return info.get_attribute_uint64(attr) || 0;
}

/**
 * Compares two folder entry records according to sort mode & direction.
 */
export function sortEntries(entries, sortBy, descending) {
    const dir = descending ? -1 : 1;
    const copy = entries.slice();

    copy.sort((a, b) => {
        let cmp = 0;

        switch (sortBy) {
        case 'name':
            cmp = a.displayName.localeCompare(b.displayName, undefined, {
                numeric: true,
                sensitivity: 'base',
            });
            break;

        case 'date-created': {
            const ta = a.ctime || a.mtime;
            const tb = b.ctime || b.mtime;
            cmp = ta - tb;
            break;
        }

        case 'kind':
            if (a.isDir !== b.isDir) {
                cmp = a.isDir ? -1 : 1;
            } else {
                cmp = (a.contentType || '').localeCompare(b.contentType || '');
            }
            break;

        case 'date-modified':
        default:
            cmp = a.mtime - b.mtime;
            break;
        }

        if (cmp === 0) {
            return a.displayName.localeCompare(b.displayName, undefined, {
                numeric: true,
                sensitivity: 'base',
            });
        }

        return cmp * dir;
    });

    return copy;
}

/**
 * Async directory listing helper (used for both root stacks and subfolder drill-down).
 */
export async function listDirectoryAsync(dirPath, options = {}, cancellable = null) {
    const expanded = expandPath(dirPath);
    const dirFile = Gio.File.new_for_path(expanded);

    const sortBy = options.sortBy ?? 'date-modified';
    const sortDescending = options.sortDescending ?? true;
    const showHidden = options.showHidden ?? false;

    const enumerator = await enumerateChildrenAsync(dirFile, cancellable);
    const entries = [];

    try {
        while (true) {
            if (cancellable?.is_cancelled())
                break;

            const infos = await nextFilesAsync(enumerator, BATCH_SIZE, cancellable);
            if (!infos || infos.length === 0)
                break;

            for (const info of infos) {
                const name = info.get_name();
                if (!name)
                    continue;

                const isHidden = info.get_is_hidden() || info.get_is_backup() || name.startsWith('.');
                if (!showHidden && isHidden)
                    continue;

                const childFile = dirFile.get_child(name);
                const fileType = info.get_file_type();
                const isDir = fileType === Gio.FileType.DIRECTORY;
                const mtime = getTimeAttr(info, 'time::modified');
                const ctime = getTimeAttr(info, 'time::created') ||
                    getTimeAttr(info, 'time::changed') ||
                    mtime;

                entries.push({
                    name,
                    displayName: info.get_display_name() || name,
                    path: childFile.get_path(),
                    uri: childFile.get_uri(),
                    file: childFile,
                    isDir,
                    contentType: info.get_content_type() || (isDir ? 'inode/directory' : 'application/octet-stream'),
                    icon: info.get_icon() || new Gio.ThemedIcon({
                        name: isDir ? 'folder' : 'text-x-generic',
                    }),
                    size: info.get_size(),
                    mtime,
                    ctime,
                });
            }
        }
    } finally {
        await closeEnumeratorAsync(enumerator);
    }

    return sortEntries(entries, sortBy, sortDescending);
}

/**
 * Async query for a folder's Gio.Icon (preserves XDG folder icons like folder-download).
 */
export async function queryFolderIconAsync(dirPath, cancellable = null) {
    try {
        const file = Gio.File.new_for_path(expandPath(dirPath));
        const info = await queryInfoAsync(file, 'standard::icon', cancellable);
        return info.get_icon() || new Gio.ThemedIcon({ name: 'folder' });
    } catch (_e) {
        return new Gio.ThemedIcon({ name: 'folder' });
    }
}

/**
 * Live-monitored folder model for a configured Stack.
 * Shared across multi-monitor docks so each stack only keeps one Gio.FileMonitor.
 */
export class FolderModel {
    constructor(stackConfig) {
        this._config = { ...stackConfig };
        this._entries = [];
        this._knownNames = new Set();
        this._folderIcon = new Gio.ThemedIcon({ name: 'folder' });
        this._loaded = false;
        this._error = null;

        this._listeners = new Set();
        this._monitor = null;
        this._monitorSignalId = 0;
        this._debounceId = 0;
        this._cancellable = null;
        this._destroyed = false;

        this._setupMonitor();
        this.refresh();
    }

    get config() {
        return this._config;
    }

    get path() {
        return expandPath(this._config.path);
    }

    get entries() {
        return this._entries;
    }

    get folderIcon() {
        return this._folderIcon;
    }

    get loaded() {
        return this._loaded;
    }

    get error() {
        return this._error;
    }

    subscribe(callback) {
        this._listeners.add(callback);
        return () => this._listeners.delete(callback);
    }

    updateConfig(newConfig) {
        if (this._destroyed)
            return;

        const oldPath = this.path;
        const oldHidden = this._config.showHidden;
        const oldSortBy = this._config.sortBy;
        const oldSortDesc = this._config.sortDescending;

        this._config = { ...newConfig };

        if (this.path !== oldPath) {
            this._loaded = false;
            this._knownNames.clear();
            this._teardownMonitor();
            this._setupMonitor();
            this.refresh();
            return;
        }

        if (this._config.showHidden !== oldHidden) {
            this.refresh();
            return;
        }

        if (this._config.sortBy !== oldSortBy || this._config.sortDescending !== oldSortDesc) {
            this._entries = sortEntries(
                this._entries,
                this._config.sortBy,
                this._config.sortDescending
            );
            this._notify();
            return;
        }

        this._notify();
    }

    _setupMonitor() {
        try {
            const file = Gio.File.new_for_path(this.path);
            this._monitor = file.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitorSignalId = this._monitor.connect('changed', () => {
                this._scheduleRefresh();
            });
        } catch (e) {
            console.warn(`[GStacks] Cannot monitor directory ${this.path}:`, e.message);
            this._monitor = null;
        }
    }

    _teardownMonitor() {
        if (this._debounceId) {
            GLib.Source.remove(this._debounceId);
            this._debounceId = 0;
        }
        if (this._monitor) {
            if (this._monitorSignalId) {
                this._monitor.disconnect(this._monitorSignalId);
                this._monitorSignalId = 0;
            }
            this._monitor.cancel();
            this._monitor = null;
        }
    }

    _scheduleRefresh() {
        if (this._destroyed)
            return;
        if (this._debounceId) {
            GLib.Source.remove(this._debounceId);
            this._debounceId = 0;
        }
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DEBOUNCE_MS, () => {
            this._debounceId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    async refresh() {
        if (this._destroyed)
            return;

        if (this._cancellable)
            this._cancellable.cancel();

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        try {
            const [entries, folderIcon] = await Promise.all([
                listDirectoryAsync(this.path, {
                    sortBy: this._config.sortBy,
                    sortDescending: this._config.sortDescending,
                    showHidden: this._config.showHidden,
                }, cancellable),
                queryFolderIconAsync(this.path, cancellable),
            ]);

            if (this._destroyed || cancellable.is_cancelled())
                return;

            const wasLoaded = this._loaded;
            const prevNames = this._knownNames;
            const nextNames = new Set(entries.map(e => e.name));
            let addedCount = 0;

            if (wasLoaded) {
                for (const name of nextNames) {
                    if (!prevNames.has(name))
                        addedCount++;
                }
            }

            this._entries = entries;
            this._knownNames = nextNames;
            this._folderIcon = folderIcon;
            this._loaded = true;
            this._error = null;
            this._notify({ addedCount });
        } catch (e) {
            if (this._destroyed || cancellable.is_cancelled())
                return;
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;

            this._entries = [];
            this._loaded = true;
            this._error = e.message || String(e);
            this._notify();
        }
    }

    _notify(meta = { addedCount: 0 }) {
        if (this._destroyed)
            return;
        for (const cb of this._listeners) {
            try {
                cb(this, meta);
            } catch (e) {
                console.error('[GStacks] FolderModel listener error:', e);
            }
        }
    }

    destroy() {
        this._destroyed = true;
        this._listeners.clear();
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._teardownMonitor();
    }
}
