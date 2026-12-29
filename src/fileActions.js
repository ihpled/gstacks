import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { expandPath, getStackLabel } from './stackConfig.js';
import { isThumbnailable } from './thumbnails.js';

const activeToasts = new Set(); // { actor, timerId }
let actionsDisabled = false;

export function initFileActions() {
    actionsDisabled = false;
}

/**
 * Safely resolves the event target actor across GNOME 45–51.
 */
export function getEventActor(event) {
    try {
        return event.get_source?.() ?? global.stage.get_event_actor?.(event) ?? null;
    } catch (_e) {
        return null;
    }
}

/**
 * Opens a local folder path in the default file manager.
 */
export function openFolderInFiles(path) {
    try {
        const uri = Gio.File.new_for_path(expandPath(path)).get_uri();
        Gio.AppInfo.launch_default_for_uri(uri, null);
    } catch (e) {
        console.error('[GStacks] Failed to open folder:', e);
    }
}

/**
 * Launches a file or folder with its default application.
 */
export function launchEntry(entry) {
    try {
        Gio.AppInfo.launch_default_for_uri(entry.uri, null);
    } catch (e) {
        console.error('[GStacks] Failed to launch entry:', entry?.uri, e);
    }
}

/**
 * Highlights a file in Nautilus via org.freedesktop.FileManager1, with folder fallback.
 */
export function revealInFiles(entry) {
    try {
        Gio.DBus.session.call(
            'org.freedesktop.FileManager1',
            '/org/freedesktop/FileManager1',
            'org.freedesktop.FileManager1',
            'ShowItems',
            new GLib.Variant('(ass)', [[entry.uri], '']),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (_e) {
                    const parent = entry.file?.get_parent();
                    if (parent)
                        openFolderInFiles(parent.get_path());
                }
            }
        );
    } catch (_e) {
        const parent = entry.file?.get_parent();
        if (parent)
            openFolderInFiles(parent.get_path());
    }
}

/**
 * Copies the file path to the system clipboard.
 */
export function copyPath(entry) {
    if (!entry?.path)
        return;
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, entry.path);
}

/**
 * Sends a file or folder to Trash asynchronously.
 */
export function trashEntryAsync(entry, onSuccess, onError = null) {
    if (!entry?.file)
        return;
    entry.file.trash_async(GLib.PRIORITY_DEFAULT, null, (src, res) => {
        try {
            src.trash_finish(res);
            onSuccess?.();
        } catch (e) {
            console.error('[GStacks] Failed to trash entry:', e);
            onError?.(e);
        }
    });
}

/**
 * Shows a lightweight transient toast pill near the bottom-center of the given monitor.
 */
export function showToast(text, iconName = 'emblem-ok-symbolic', monitorIndex = null) {
    if (actionsDisabled)
        return;
    try {
        const idx = monitorIndex ?? Main.layoutManager.primaryIndex;
        const monitor = Main.layoutManager.monitors[idx] || Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const box = new St.BoxLayout({
            style_class: 'gstack-toast',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(new St.Icon({
            icon_name: iconName,
            icon_size: 16,
            style_class: 'gstack-toast-icon',
        }));
        box.add_child(new St.Label({
            text,
            style_class: 'gstack-toast-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        box.opacity = 0;
        Main.uiGroup.add_child(box);
        box.ensure_style();

        const [, natW] = box.get_preferred_width(-1);
        const [, natH] = box.get_preferred_height(-1);
        const x = Math.round(monitor.x + (monitor.width - natW) / 2);
        const y = Math.round(monitor.y + monitor.height - natH - 92);
        box.set_position(x, y);

        const toastRec = { actor: box, timerId: 0 };
        activeToasts.add(toastRec);

        box.connect('destroy', () => {
            if (toastRec.timerId) {
                GLib.Source.remove(toastRec.timerId);
                toastRec.timerId = 0;
            }
            activeToasts.delete(toastRec);
        });

        box.ease({
            opacity: 255,
            duration: 160,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!box.get_stage())
                    return;
                toastRec.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1450, () => {
                    toastRec.timerId = 0;
                    if (!box.get_stage())
                        return GLib.SOURCE_REMOVE;
                    box.ease({
                        opacity: 0,
                        duration: 240,
                        mode: Clutter.AnimationMode.EASE_IN_QUAD,
                        onComplete: () => box.destroy(),
                    });
                    return GLib.SOURCE_REMOVE;
                });
            },
        });
    } catch (_e) {
        // Non-critical UI feedback
    }
}

// -----------------------------------------------------------------------------
// Quick Look (GNOME Sushi via org.gnome.NautilusPreviewer + built-in fallback)
// -----------------------------------------------------------------------------

let activeLightbox = null;
let activeSushiWatch = null;
let detectedSushiAttemptIndex = -1;

export function cancelQuickLookWatch() {
    if (!activeSushiWatch)
        return;
    const watch = activeSushiWatch;
    activeSushiWatch = null;
    for (const subId of [watch.propsSubId, watch.ownerSubId, watch.selectionSubId]) {
        if (!subId)
            continue;
        try {
            Gio.DBus.session.signal_unsubscribe(subId);
        } catch (_e) {
            // Ignore
        }
    }
}

function watchSushiSession({ onClosed = null, onSelectionEvent = null } = {}) {
    cancelQuickLookWatch();
    if (!onClosed && !onSelectionEvent)
        return;

    const triggerClosed = () => {
        if (!activeSushiWatch)
            return;
        cancelQuickLookWatch();
        onClosed?.();
    };

    let propsSubId = 0;
    let ownerSubId = 0;
    let selectionSubId = 0;

    try {
        propsSubId = Gio.DBus.session.signal_subscribe(
            'org.gnome.NautilusPreviewer',
            'org.freedesktop.DBus.Properties',
            'PropertiesChanged',
            '/org/gnome/NautilusPreviewer',
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                try {
                    const [ifaceName, changedProps] = params.deepUnpack();
                    if (ifaceName === 'org.gnome.NautilusPreviewer2' &&
                        changedProps &&
                        Object.prototype.hasOwnProperty.call(changedProps, 'Visible')) {
                        const raw = changedProps.Visible;
                        const visible = raw instanceof GLib.Variant ? raw.unpack() : raw;
                        if (visible === false)
                            triggerClosed();
                    }
                } catch (_e) {
                    // Ignore malformed signals
                }
            }
        );

        ownerSubId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            'org.gnome.NautilusPreviewer',
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                try {
                    const [_name, _oldOwner, newOwner] = params.deepUnpack();
                    if (!newOwner)
                        triggerClosed();
                } catch (_e) {
                    // Ignore malformed signals
                }
            }
        );

        if (onSelectionEvent) {
            selectionSubId = Gio.DBus.session.signal_subscribe(
                'org.gnome.NautilusPreviewer',
                'org.gnome.NautilusPreviewer2',
                'SelectionEvent',
                '/org/gnome/NautilusPreviewer',
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    try {
                        const [direction] = params.deepUnpack();
                        onSelectionEvent(direction);
                    } catch (_e) {
                        // Ignore malformed signals
                    }
                }
            );
        }
    } catch (_e) {
        for (const subId of [propsSubId, ownerSubId, selectionSubId]) {
            if (!subId)
                continue;
            try {
                Gio.DBus.session.signal_unsubscribe(subId);
            } catch (_err) {
                // Ignore
            }
        }
        return;
    }

    activeSushiWatch = { propsSubId, ownerSubId, selectionSubId };
}

function closeLightbox() {
    if (!activeLightbox)
        return;
    const lb = activeLightbox;
    activeLightbox = null;
    if (lb.grab) {
        try {
            Main.popModal(lb.grab);
        } catch (_e) {
            // Ignore
        }
    }
    if (lb.cancellable)
        lb.cancellable.cancel();
    if (lb.actor)
        lb.actor.destroy();
}

function showFallbackImageLightbox(entry, thumbnailCache, monitorIndex) {
    closeLightbox();

    const idx = monitorIndex ?? Main.layoutManager.primaryIndex;
    const monitor = Main.layoutManager.monitors[idx] || Main.layoutManager.primaryMonitor;
    if (!monitor)
        return;

    const cancellable = new Gio.Cancellable();
    const overlay = new St.Widget({
        style_class: 'gstack-lightbox',
        layout_manager: new Clutter.BinLayout(),
        reactive: true,
        can_focus: true,
        x: monitor.x,
        y: monitor.y,
        width: monitor.width,
        height: monitor.height,
    });

    const card = new St.BoxLayout({
        style_class: 'gstack-lightbox-card',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    if (card.orientation !== undefined)
        card.orientation = Clutter.Orientation.VERTICAL;
    else
        card.vertical = true;

    const maxPreview = Math.min(540, Math.round(Math.min(monitor.width, monitor.height) * 0.65));
    const preview = thumbnailCache.createPreviewWidget(entry, maxPreview, true, cancellable);
    card.add_child(preview);

    const caption = new St.Label({
        text: entry.displayName,
        style_class: 'gstack-lightbox-caption',
        x_align: Clutter.ActorAlign.CENTER,
    });
    card.add_child(caption);
    overlay.add_child(card);

    overlay.connect('button-press-event', () => {
        closeLightbox();
        return Clutter.EVENT_STOP;
    });

    overlay.connect('key-press-event', (_a, event) => {
        const sym = event.get_key_symbol();
        if (sym === Clutter.KEY_Escape || sym === Clutter.KEY_space) {
            closeLightbox();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    });

    Main.uiGroup.add_child(overlay);
    let grab = null;
    try {
        grab = Main.pushModal(overlay, { actionMode: Shell.ActionMode.POPUP });
        global.stage.set_key_focus(overlay);
    } catch (_e) {
        grab = null;
    }

    activeLightbox = { actor: overlay, grab, cancellable };
}

function getSushiActivationToken(entry) {
    try {
        const launchContext = global.create_app_launch_context(global.get_current_time(), -1);
        const appInfo = Shell.AppSystem.get_default()
            .lookup_app('org.gnome.NautilusPreviewer.desktop')?.get_app_info() ?? null;
        const files = entry?.file ? [entry.file] : [];
        return launchContext.get_startup_notify_id(appInfo, files) ?? '';
    } catch (_e) {
        return '';
    }
}

function callSushiShowFile(uri, { closeIfAlreadyShown = true, activationToken = '', onSuccess = null, onFailure = null } = {}) {
    const attempts = [
        // GNOME Sushi 50+ (NautilusPreviewer2 with activationToken)
        {
            iface: 'org.gnome.NautilusPreviewer2',
            params: new GLib.Variant('(ssbs)', [uri, '', closeIfAlreadyShown, activationToken]),
        },
        // GNOME Sushi 3.34–49 (NautilusPreviewer2 without activationToken)
        {
            iface: 'org.gnome.NautilusPreviewer2',
            params: new GLib.Variant('(ssb)', [uri, '', closeIfAlreadyShown]),
        },
        // Legacy GNOME Sushi (< 3.34)
        {
            iface: 'org.gnome.NautilusPreviewer',
            params: new GLib.Variant('(sib)', [uri, 0, closeIfAlreadyShown]),
        },
    ];

    const order = [];
    if (detectedSushiAttemptIndex >= 0 && detectedSushiAttemptIndex < attempts.length)
        order.push(detectedSushiAttemptIndex);
    for (let i = 0; i < attempts.length; i++) {
        if (!order.includes(i))
            order.push(i);
    }

    const tryPos = pos => {
        if (pos >= order.length) {
            onFailure?.();
            return;
        }

        const attemptIdx = order[pos];
        const { iface, params } = attempts[attemptIdx];
        try {
            Gio.DBus.session.call(
                'org.gnome.NautilusPreviewer',
                '/org/gnome/NautilusPreviewer',
                iface,
                'ShowFile',
                params,
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                        detectedSushiAttemptIndex = attemptIdx;
                        onSuccess?.();
                    } catch (e) {
                        if (detectedSushiAttemptIndex === attemptIdx)
                            detectedSushiAttemptIndex = -1;
                        const msg = e?.message ?? '';
                        if (msg.includes('ServiceUnknown') || msg.includes('NameHasNoOwner')) {
                            onFailure?.();
                            return;
                        }
                        tryPos(pos + 1);
                    }
                }
            );
        } catch (_e) {
            tryPos(pos + 1);
        }
    };

    tryPos(0);
}

/**
 * Updates the file currently displayed in an open GNOME Sushi Quick Look window
 * without closing it or resetting the active session watch.
 */
export function updateQuickLookEntry(entry) {
    if (!entry?.uri)
        return;
    callSushiShowFile(entry.uri, {
        closeIfAlreadyShown: false,
        activationToken: '',
    });
}

/**
 * Opens macOS-style Quick Look via GNOME Sushi (org.gnome.NautilusPreviewer2,
 * with fallbacks for older Sushi D-Bus signatures), falling back to an
 * in-Shell image lightbox or default app when Sushi is unavailable.
 */
export function quickLookEntry(entry, thumbnailCache = null, monitorIndex = null, callbacks = null) {
    if (!entry?.uri)
        return;

    const onSushiOpened = typeof callbacks === 'function' ? callbacks : callbacks?.onSushiOpened ?? null;
    const onSushiClosed = typeof callbacks === 'function' ? null : callbacks?.onSushiClosed ?? null;
    const onSelectionEvent = typeof callbacks === 'function' ? null : callbacks?.onSelectionEvent ?? null;

    let sushiCallSucceeded = false;
    let closedBeforeReply = false;

    if (onSushiClosed || onSelectionEvent) {
        watchSushiSession({
            onClosed: onSushiClosed
                ? () => {
                    if (sushiCallSucceeded)
                        onSushiClosed();
                    else
                        closedBeforeReply = true;
                }
                : null,
            onSelectionEvent: onSelectionEvent
                ? direction => {
                    if (sushiCallSucceeded)
                        onSelectionEvent(direction);
                }
                : null,
        });
    } else {
        cancelQuickLookWatch();
    }

    const activationToken = getSushiActivationToken(entry);

    callSushiShowFile(entry.uri, {
        closeIfAlreadyShown: true,
        activationToken,
        onSuccess: () => {
            sushiCallSucceeded = true;
            if (!closedBeforeReply)
                onSushiOpened?.();
        },
        onFailure: () => {
            cancelQuickLookWatch();
            if (thumbnailCache && isThumbnailable(entry))
                showFallbackImageLightbox(entry, thumbnailCache, monitorIndex);
            else
                launchEntry(entry);
        },
    });
}

export function cleanupQuickLook() {
    actionsDisabled = true;
    cancelQuickLookWatch();
    detectedSushiAttemptIndex = -1;
    closeLightbox();
    for (const rec of Array.from(activeToasts)) {
        if (rec.timerId) {
            GLib.Source.remove(rec.timerId);
            rec.timerId = 0;
        }
        try {
            rec.actor?.destroy();
        } catch (_e) {
            // Ignore
        }
    }
    activeToasts.clear();
}

// -----------------------------------------------------------------------------
// Collision-safe Async File Move / Copy
// -----------------------------------------------------------------------------

function resolveUniqueChild(targetDirFile, basename) {
    let candidate = targetDirFile.get_child(basename);
    if (!candidate.query_exists(null))
        return candidate;

    const dotIdx = basename.lastIndexOf('.');
    const hasExt = dotIdx > 0 && dotIdx < basename.length - 1;
    const stem = hasExt ? basename.slice(0, dotIdx) : basename;
    const ext = hasExt ? basename.slice(dotIdx) : '';

    for (let i = 2; i < 1000; i++) {
        candidate = targetDirFile.get_child(`${stem} (${i})${ext}`);
        if (!candidate.query_exists(null))
            return candidate;
    }
    return targetDirFile.get_child(`${stem}-${Date.now()}${ext}`);
}

function moveFileAsync(src, dest) {
    return new Promise((resolve, reject) => {
        src.move_async(
            dest,
            Gio.FileCopyFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            null,
            null,
            (file, res) => {
                try {
                    file.move_finish(res);
                    resolve(dest);
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function copySingleFileAsync(src, dest) {
    return new Promise((resolve, reject) => {
        src.copy_async(
            dest,
            Gio.FileCopyFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            null,
            null,
            (file, res) => {
                try {
                    file.copy_finish(res);
                    resolve(dest);
                } catch (e) {
                    reject(e);
                }
            }
        );
    });
}

function enumerateNamesAsync(dirFile) {
    return new Promise((resolve, reject) => {
        dirFile.enumerate_children_async(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT,
            null,
            (src, res) => {
                try {
                    const en = src.enumerate_children_finish(res);
                    const children = [];
                    const readNext = () => {
                        en.next_files_async(64, GLib.PRIORITY_DEFAULT, null, (eSrc, eRes) => {
                            try {
                                const infos = eSrc.next_files_finish(eRes);
                                if (!infos || infos.length === 0) {
                                    en.close_async(GLib.PRIORITY_DEFAULT, null, () => {});
                                    resolve(children);
                                    return;
                                }
                                for (const info of infos) {
                                    children.push({
                                        name: info.get_name(),
                                        isDir: info.get_file_type() === Gio.FileType.DIRECTORY,
                                    });
                                }
                                readNext();
                            } catch (err) {
                                reject(err);
                            }
                        });
                    };
                    readNext();
                } catch (err) {
                    reject(err);
                }
            }
        );
    });
}

async function copyRecursiveAsync(src, dest, isDir) {
    if (!isDir) {
        await copySingleFileAsync(src, dest);
        return dest;
    }

    dest.make_directory_with_parents(null);
    const children = await enumerateNamesAsync(src);
    for (const child of children) {
        await copyRecursiveAsync(
            src.get_child(child.name),
            dest.get_child(child.name),
            child.isDir
        );
    }
    return dest;
}

/**
 * Moves or copies `entry` into `targetDirPath` safely without clobbering existing files.
 */
export async function transferEntryAsync(entry, targetDirPath, { copy = false } = {}) {
    if (!entry?.file || !targetDirPath)
        return null;

    const expandedTarget = expandPath(targetDirPath);
    const targetDirFile = Gio.File.new_for_path(expandedTarget);
    const srcParent = entry.file.get_parent();

    // Moving into the exact same folder is a no-op
    if (!copy && srcParent && srcParent.equal(targetDirFile))
        return null;

    // Prevent dropping a folder into itself or a descendant
    if (entry.isDir && (entry.file.equal(targetDirFile) || targetDirFile.has_prefix(entry.file)))
        return null;

    const destFile = resolveUniqueChild(targetDirFile, entry.name);

    if (copy)
        return copyRecursiveAsync(entry.file, destFile, entry.isDir);

    return moveFileAsync(entry.file, destFile);
}

// -----------------------------------------------------------------------------
// Drag-Out from Stack -> Desktop (DING / ~/Desktop), another Stack, or Trash
// -----------------------------------------------------------------------------

function getDesktopDirPath() {
    return GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP) ||
        GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
}

export function pointInActor(actor, stageX, stageY) {
    if (!actor || !actor.visible || !actor.mapped)
        return false;
    const [ax, ay] = actor.get_transformed_position();
    const [aw, ah] = actor.get_transformed_size();
    return stageX >= ax && stageX <= ax + aw && stageY >= ay && stageY <= ay + ah;
}

function findTopNormalWindowAt(stageX, stageY) {
    // Exclude top panel
    const panel = Main.layoutManager.panelBox;
    if (panel && pointInActor(panel, stageX, stageY))
        return 'panel';

    const activeWorkspace = global.workspace_manager?.get_active_workspace?.();
    const actors = global.get_window_actors?.() ?? global.window_group?.get_children?.() ?? [];

    for (let i = actors.length - 1; i >= 0; i--) {
        const actor = actors[i];
        const win = actor?.meta_window;
        if (!win || !actor.visible || win.minimized)
            continue;

        if (activeWorkspace && !win.is_on_all_workspaces() && win.get_workspace() !== activeWorkspace)
            continue;

        const wtype = win.get_window_type();
        if (wtype === Meta.WindowType.DESKTOP ||
            wtype === Meta.WindowType.DOCK ||
            wtype === Meta.WindowType.NOTIFICATION ||
            wtype === Meta.WindowType.TOOLTIP) {
            continue;
        }

        // Ignore gtk4-ding / DING desktop icon windows (they ARE the desktop!)
        const wmClass = (win.get_wm_class?.() || '').toLowerCase();
        const gtkAppId = (win.get_gtk_application_id?.() || '').toLowerCase();
        const title = (win.get_title?.() || '');
        if (wmClass.includes('ding') || gtkAppId.includes('ding') || title.includes('@!'))
            continue;

        const rect = win.get_frame_rect();
        if (stageX >= rect.x && stageX <= rect.x + rect.width &&
            stageY >= rect.y && stageY <= rect.y + rect.height) {
            return win;
        }
    }

    return null;
}

function isNautilusWindow(win) {
    if (!win || typeof win === 'string')
        return false;
    const wmClass = (win.get_wm_class?.() || '').toLowerCase();
    const gtkAppId = (win.get_gtk_application_id?.() || '').toLowerCase();
    return wmClass === 'org.gnome.nautilus' ||
        gtkAppId === 'org.gnome.nautilus' ||
        wmClass === 'nautilus';
}

function queryNautilusWindowsAsync() {
    return new Promise(resolve => {
        try {
            Gio.DBus.session.call(
                'com.gnomext.gstacks.NautilusBridge',
                '/com/gnomext/gstacks/NautilusBridge',
                'com.gnomext.gstacks.NautilusBridge',
                'GetOpenWindows',
                null,
                new GLib.VariantType('(a(ss))'),
                Gio.DBusCallFlags.NO_AUTO_START,
                300,
                null,
                (conn, res) => {
                    try {
                        const out = conn.call_finish(res);
                        const [pairs] = out.deep_unpack();
                        resolve(Array.isArray(pairs) ? pairs : []);
                    } catch (_e) {
                        resolve([]);
                    }
                }
            );
        } catch (_e) {
            resolve([]);
        }
    });
}

function resolveNautilusFolderForWindow(win, nautilusWindows) {
    if (!nautilusWindows || nautilusWindows.length === 0)
        return null;

    const winTitle = (win.get_title?.() || '').trim();
    let matchedUri = null;

    for (const [title, uri] of nautilusWindows) {
        if (uri && title === winTitle) {
            matchedUri = uri;
            break;
        }
    }

    if (!matchedUri && nautilusWindows.length === 1)
        matchedUri = nautilusWindows[0][1];

    if (!matchedUri || !matchedUri.startsWith('file://'))
        return null;

    try {
        const file = Gio.File.new_for_uri(matchedUri);
        const path = file.get_path();
        if (!path)
            return null;
        return {
            path,
            label: file.get_basename() || winTitle || 'Files',
        };
    } catch (_e) {
        return null;
    }
}

export function findTrashTileAt(stageX, stageY) {
    const uiGroup = Main.layoutManager.uiGroup;
    if (!uiGroup)
        return null;

    for (const child of uiGroup.get_children()) {
        if (child.name !== 'dashtodockContainer' || !child.dash?._box)
            continue;
        if (!pointInActor(child, stageX, stageY))
            continue;

        for (const itemContainer of child.dash._box.get_children()) {
            const tile = itemContainer.child;
            if (!tile || !pointInActor(tile, stageX, stageY))
                continue;

            const appId = (tile._delegate?.app?.get_id?.() || tile.app?.get_id?.() || '').toLowerCase();
            const label = (tile.accessible_name || tile.label_actor?.text || '').toLowerCase();
            if (appId.includes('trash') || label.includes('trash') || label.includes('cestino'))
                return tile;
        }
    }
    return null;
}

/**
 * Attaches native GNOME Shell DND (DND.makeDraggable) to any Stack item actor
 * (Grid tile, List row, Fan item). Works reliably across GNOME 45–51 including
 * Clutter gesture/grab changes in GNOME 50/51.
 *
 * Dragging hides the popup visually while keeping the source actor alive until
 * drag-end, then lets the user drop onto Desktop (~/Desktop -> gtk4-ding),
 * another GStack dock icon, or Dash to Dock's Trash icon. Hold Ctrl to Copy.
 */
export function attachDragOut(actor, {
    entry,
    thumbnailCache,
    showThumbnails,
    getStackItems,
    onDragStart,
    onDragFinish,
    onTransferDone,
}) {
    if (!actor || !entry)
        return null;

    let dropOverlay = null;
    let ghostCancellable = null;
    let ghostBox = null;
    let statusLabel = null;
    let highlightedStackItem = null;
    let currentTarget = null;
    let copyMode = false;
    let nautilusWindows = [];
    let dragEndIdleId = 0;
    const lockedDocks = new Set();

    const setHighlight = item => {
        if (highlightedStackItem === item)
            return;
        highlightedStackItem?.setDropHighlight?.(false);
        highlightedStackItem = item;
        highlightedStackItem?.setDropHighlight?.(true);
    };

    const cleanupOverlay = () => {
        setHighlight(null);
        if (dragEndIdleId) {
            GLib.Source.remove(dragEndIdleId);
            dragEndIdleId = 0;
        }
        if (ghostCancellable) {
            ghostCancellable.cancel();
            ghostCancellable = null;
        }
        if (dropOverlay) {
            dropOverlay.destroy();
            dropOverlay = null;
        }
        ghostBox = null;
        statusLabel = null;
        currentTarget = null;

        for (const dock of lockedDocks)
            dock.dash?.emit('menu-closed');
        lockedDocks.clear();
    };

    const evaluateTarget = (cx, cy) => {
        const [, , modState] = global.get_pointer();
        copyMode = (modState & Clutter.ModifierType.CONTROL_MASK) !== 0;

        // 1. Check GStack dock icons
        const items = getStackItems?.() ?? [];
        let matchedStack = null;
        for (const item of items) {
            if (pointInActor(item.anchorActor, cx, cy)) {
                matchedStack = item;
                break;
            }
        }

        if (matchedStack) {
            const targetPath = expandPath(matchedStack.config.path);
            const srcParent = entry.file?.get_parent()?.get_path();
            if (!copyMode && srcParent === targetPath) {
                setHighlight(null);
                currentTarget = { kind: 'none' };
                statusLabel?.set_text(_('Hold Ctrl to copy here'));
                ghostBox?.remove_style_class_name('valid-drop');
                ghostBox?.remove_style_class_name('trash-drop');
                return DND.DragMotionResult.NO_DROP;
            }
            setHighlight(matchedStack);
            const label = getStackLabel(matchedStack.config);
            currentTarget = { kind: 'stack', item: matchedStack, path: targetPath, label };
            statusLabel?.set_text(
                copyMode ? _('Copy to %s').format(label) : _('Move to %s').format(label)
            );
            ghostBox?.add_style_class_name('valid-drop');
            ghostBox?.remove_style_class_name('trash-drop');
            return copyMode ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.MOVE_DROP;
        }

        setHighlight(null);

        // 2. Check Dash to Dock Trash icon
        const trashTile = findTrashTileAt(cx, cy);
        if (trashTile) {
            currentTarget = { kind: 'trash' };
            statusLabel?.set_text(_('Move to Trash'));
            ghostBox?.remove_style_class_name('valid-drop');
            ghostBox?.add_style_class_name('trash-drop');
            return DND.DragMotionResult.MOVE_DROP;
        }

        // 3. Check Desktop background / DING desktop OR open Nautilus window
        const topWin = findTopNormalWindowAt(cx, cy);
        if (topWin === null) {
            const desktopPath = getDesktopDirPath();
            const srcParent = entry.file?.get_parent()?.get_path();
            if (!copyMode && srcParent === desktopPath) {
                currentTarget = { kind: 'none' };
                statusLabel?.set_text(_('Already on Desktop (Ctrl to copy)'));
                ghostBox?.remove_style_class_name('valid-drop');
                ghostBox?.remove_style_class_name('trash-drop');
                return DND.DragMotionResult.NO_DROP;
            }
            currentTarget = { kind: 'desktop', path: desktopPath };
            statusLabel?.set_text(copyMode ? _('Copy to Desktop') : _('Move to Desktop'));
            ghostBox?.add_style_class_name('valid-drop');
            ghostBox?.remove_style_class_name('trash-drop');
            return copyMode ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.MOVE_DROP;
        }

        if (isNautilusWindow(topWin)) {
            const folder = resolveNautilusFolderForWindow(topWin, nautilusWindows);
            if (folder) {
                const srcParent = entry.file?.get_parent()?.get_path();
                if (!copyMode && srcParent === folder.path) {
                    currentTarget = { kind: 'none' };
                    statusLabel?.set_text(_('Already in %s (Ctrl to copy)').format(folder.label));
                    ghostBox?.remove_style_class_name('valid-drop');
                    ghostBox?.remove_style_class_name('trash-drop');
                    return DND.DragMotionResult.NO_DROP;
                }
                currentTarget = { kind: 'nautilus', path: folder.path, label: folder.label };
                statusLabel?.set_text(
                    copyMode ? _('Copy to %s').format(folder.label) : _('Move to %s').format(folder.label)
                );
                ghostBox?.add_style_class_name('valid-drop');
                ghostBox?.remove_style_class_name('trash-drop');
                return copyMode ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.MOVE_DROP;
            }
        }

        currentTarget = { kind: 'none' };
        statusLabel?.set_text(_('Drop on Desktop, Files, Stack, or Trash'));
        ghostBox?.remove_style_class_name('valid-drop');
        ghostBox?.remove_style_class_name('trash-drop');
        return DND.DragMotionResult.NO_DROP;
    };

    const dropDelegate = {
        handleDragOver(_source, _dragActor, x, y) {
            return evaluateTarget(x, y);
        },

        acceptDrop(_source, dragActor, x, y) {
            evaluateTarget(x, y);
            const target = currentTarget;
            const doCopy = copyMode;
            const monitorIdx = Main.layoutManager.findIndexForActor?.(dragActor) ??
                Main.layoutManager.primaryIndex;

            if (!target || target.kind === 'none')
                return false;

            if (target.kind === 'trash') {
                trashEntryAsync(entry, () => {
                    showToast(_('Moved "%s" to Trash').format(entry.displayName), 'user-trash-symbolic', monitorIdx);
                    onTransferDone?.();
                });
                return true;
            }

            if (target.kind === 'desktop' || target.kind === 'stack' || target.kind === 'nautilus') {
                const destLabel = target.kind === 'desktop' ? _('Desktop') : target.label;
                transferEntryAsync(entry, target.path, { copy: doCopy })
                    .then(dest => {
                        if (dest) {
                            const msg = doCopy
                                ? _('Copied "%s" to %s').format(entry.displayName, destLabel)
                                : _('Moved "%s" to %s').format(entry.displayName, destLabel);
                            showToast(msg, 'emblem-ok-symbolic', monitorIdx);
                            onTransferDone?.();
                        }
                    })
                    .catch(e => {
                        console.error('[GStacks] Drag transfer failed:', e);
                        showToast(_('Transfer failed: %s').format(e.message || e), 'dialog-error-symbolic', monitorIdx);
                    });
                return true;
            }

            return false;
        },
    };

    actor._delegate = {
        getDragActor() {
            if (ghostCancellable)
                ghostCancellable.cancel();
            ghostCancellable = new Gio.Cancellable();

            ghostBox = new St.BoxLayout({
                style_class: 'gstack-drag-ghost',
                y_align: Clutter.ActorAlign.CENTER,
            });

            const preview = thumbnailCache.createPreviewWidget(
                entry,
                34,
                showThumbnails,
                ghostCancellable
            );
            ghostBox.add_child(preview);

            const textCol = new St.BoxLayout({
                style_class: 'gstack-drag-ghost-text',
            });
            if (textCol.orientation !== undefined)
                textCol.orientation = Clutter.Orientation.VERTICAL;
            else
                textCol.vertical = true;

            const nameLabel = new St.Label({
                text: entry.displayName,
                style_class: 'gstack-drag-ghost-name',
            });
            nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            textCol.add_child(nameLabel);

            statusLabel = new St.Label({
                text: _('Drop on Desktop, Files, Stack, or Trash'),
                style_class: 'gstack-drag-ghost-status',
            });
            textCol.add_child(statusLabel);

            ghostBox.add_child(textCol);
            return ghostBox;
        },

        getDragActorSource() {
            return actor;
        },
    };

    const draggable = DND.makeDraggable(actor, {
        restoreOnSuccess: false,
        dragActorOpacity: 240,
    });

    draggable.connect('drag-begin', () => {
        nautilusWindows = [];
        queryNautilusWindowsAsync().then(list => {
            nautilusWindows = list;
        });

        // Keep Dash to Dock visible during drag so user can drop onto another Stack or Trash
        for (const item of (getStackItems?.() ?? [])) {
            if (item.dock && !lockedDocks.has(item.dock)) {
                lockedDocks.add(item.dock);
                item.dock.dash?.emit('menu-opened');
                item.dock.showDock?.();
            }
        }

        // Hide the stack popup visually (without destroying `actor` while DND is active!)
        try {
            onDragStart?.();
        } catch (_e) {
            // Ignore
        }

        // Full-screen transparent drop catcher; DND keeps dragActor above it
        dropOverlay = new Clutter.Actor({
            name: 'gstacksDragDropOverlay',
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
            reactive: true,
        });
        dropOverlay._delegate = dropDelegate;
        Main.layoutManager.uiGroup.add_child(dropOverlay);
    });

    draggable.connect('drag-cancelled', () => {
        cleanupOverlay();
    });

    draggable.connect('drag-end', () => {
        cleanupOverlay();
        dragEndIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            dragEndIdleId = 0;
            try {
                onDragFinish?.();
            } catch (_e) {
                // Ignore
            }
            return GLib.SOURCE_REMOVE;
        });
    });

    actor.connect('destroy', () => {
        cleanupOverlay();
    });

    return draggable;
}
