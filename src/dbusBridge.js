import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    findTrashTileAt,
    pointInActor,
    showToast,
    transferEntryAsync,
    trashEntryAsync,
} from './fileActions.js';
import { expandPath, getStackLabel } from './stackConfig.js';

const SHELL_BUS_NAME = 'com.gnomext.gstacks.Shell';
const SHELL_OBJECT_PATH = '/com/gnomext/gstacks/Shell';

const SHELL_IFACE_XML = `
<node>
  <interface name="com.gnomext.gstacks.Shell">
    <method name="UpdateExternalDrag">
      <arg type="b" name="copyMode" direction="in"/>
      <arg type="s" name="targetKind" direction="out"/>
      <arg type="s" name="targetLabel" direction="out"/>
    </method>
    <method name="CompleteExternalDrag">
      <arg type="as" name="uris" direction="in"/>
      <arg type="b" name="copyMode" direction="in"/>
      <arg type="b" name="handled" direction="out"/>
    </method>
    <method name="EndExternalDrag"/>
  </interface>
</node>`;

/**
 * Exposes a lightweight session D-Bus service allowing external Wayland file managers
 * (such as our Nautilus companion extension `nautilus_gstacks.py`) to drop dragged
 * files directly onto any GStack icon or Dash to Dock's Trash icon.
 */
export class GStacksDBusBridge {
    constructor({ getStackItems }) {
        this._getStackItems = getStackItems;
        this._ownerId = 0;
        this._exported = null;

        this._highlightedItem = null;
        this._lockedDocks = new Set();
        this._badgeActor = null;
        this._lastTarget = null;
        this._lastTargetTimeUs = 0;
        this._safetyTimerId = 0;
        this._destroyed = false;
    }

    enable() {
        try {
            this._exported = Gio.DBusExportedObject.wrapJSObject(SHELL_IFACE_XML, this);
            this._exported.export(Gio.DBus.session, SHELL_OBJECT_PATH);
            this._ownerId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                SHELL_BUS_NAME,
                Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT | Gio.BusNameOwnerFlags.REPLACE,
                null,
                null,
                null
            );
        } catch (e) {
            console.error('[GStacks] Failed to export Shell D-Bus bridge:', e);
        }
    }

    _lockDocks() {
        for (const item of (this._getStackItems?.() ?? [])) {
            if (item.dock && !this._lockedDocks.has(item.dock)) {
                this._lockedDocks.add(item.dock);
                item.dock.dash?.emit('menu-opened');
                item.dock.showDock?.();
            }
        }
    }

    _unlockDocks() {
        for (const dock of this._lockedDocks) {
            try {
                dock.dash?.emit('menu-closed');
            } catch (_e) {
                // Ignore
            }
        }
        this._lockedDocks.clear();
    }

    _setHighlight(item) {
        if (this._highlightedItem === item)
            return;
        this._highlightedItem?.setDropHighlight?.(false);
        this._highlightedItem = item;
        this._highlightedItem?.setDropHighlight?.(true);
    }

    _showBadge(text, stageX, stageY, isTrash = false) {
        if (!this._badgeActor) {
            this._badgeActor = new St.Label({
                style_class: 'gstack-external-drop-badge',
            });
            Main.uiGroup.add_child(this._badgeActor);
        }
        this._badgeActor.set_text(text);
        if (isTrash)
            this._badgeActor.add_style_class_name('trash');
        else
            this._badgeActor.remove_style_class_name('trash');

        this._badgeActor.show();
        this._badgeActor.ensure_style();
        const [, natW] = this._badgeActor.get_preferred_width(-1);
        const [, natH] = this._badgeActor.get_preferred_height(-1);
        const px = Math.max(8, Math.min(Math.round(stageX - natW / 2), global.stage.width - natW - 8));
        const py = Math.max(8, Math.round(stageY - natH - 26));
        this._badgeActor.set_position(px, py);
    }

    _hideBadge() {
        if (this._badgeActor) {
            this._badgeActor.destroy();
            this._badgeActor = null;
        }
    }

    _resetSafetyTimer() {
        if (this._safetyTimerId) {
            GLib.Source.remove(this._safetyTimerId);
            this._safetyTimerId = 0;
        }
        // Auto-cleanup if external drag client crashes or forgets EndExternalDrag
        this._safetyTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._safetyTimerId = 0;
            this.EndExternalDrag();
            return GLib.SOURCE_REMOVE;
        });
    }

    _probePointerTarget() {
        const [cx, cy, modState] = global.get_pointer();
        const ctrlHeld = (modState & Clutter.ModifierType.CONTROL_MASK) !== 0;

        for (const item of (this._getStackItems?.() ?? [])) {
            if (pointInActor(item.anchorActor, cx, cy)) {
                return {
                    kind: 'stack',
                    item,
                    path: expandPath(item.config.path),
                    label: getStackLabel(item.config),
                    cx,
                    cy,
                    ctrlHeld,
                };
            }
        }

        const trashTile = findTrashTileAt(cx, cy);
        if (trashTile) {
            return {
                kind: 'trash',
                item: null,
                path: '',
                label: 'Trash',
                cx,
                cy,
                ctrlHeld,
            };
        }

        return {
            kind: '',
            item: null,
            path: '',
            label: '',
            cx,
            cy,
            ctrlHeld,
        };
    }

    UpdateExternalDrag(copyMode) {
        this._resetSafetyTimer();
        const target = this._probePointerTarget();
        const effectiveCopy = !!(copyMode || target.ctrlHeld);

        if (target.kind === 'stack') {
            this._lockDocks();
            this._setHighlight(target.item);
            this._lastTarget = target;
            this._lastTargetTimeUs = GLib.get_monotonic_time();
            this._showBadge(
                effectiveCopy ? _('Copy to %s').format(target.label) : _('Move to %s').format(target.label),
                target.cx,
                target.cy,
                false
            );
            return [target.kind, target.label];
        }

        if (target.kind === 'trash') {
            this._lockDocks();
            this._setHighlight(null);
            this._lastTarget = target;
            this._lastTargetTimeUs = GLib.get_monotonic_time();
            this._showBadge(_('Move to Trash'), target.cx, target.cy, true);
            return [target.kind, target.label];
        }

        this._setHighlight(null);
        this._hideBadge();
        return ['', ''];
    }

    CompleteExternalDrag(uris, copyMode) {
        let target = this._probePointerTarget();
        const nowUs = GLib.get_monotonic_time();

        // Allow brief 250ms grace window if pointer jittered 1-2px off icon on release
        if (!target.kind && this._lastTarget && (nowUs - this._lastTargetTimeUs) < 250_000)
            target = this._lastTarget;

        const effectiveCopy = !!(copyMode || target.ctrlHeld);
        this.EndExternalDrag();

        if (!target.kind || !Array.isArray(uris) || uris.length === 0)
            return false;

        const entries = [];
        for (const uri of uris) {
            try {
                const file = Gio.File.new_for_uri(uri);
                const path = file.get_path();
                if (!path)
                    continue;
                const info = file.query_info(
                    'standard::name,standard::display-name,standard::type',
                    Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                    null
                );
                entries.push({
                    uri,
                    path,
                    file,
                    name: info.get_name(),
                    displayName: info.get_display_name() || info.get_name(),
                    isDir: info.get_file_type() === Gio.FileType.DIRECTORY,
                });
            } catch (_e) {
                // Skip invalid URI
            }
        }

        if (entries.length === 0)
            return false;

        const monitorIdx = Main.layoutManager.primaryIndex;

        if (target.kind === 'trash') {
            let doneCount = 0;
            for (const entry of entries) {
                trashEntryAsync(entry, () => {
                    if (this._destroyed)
                        return;
                    doneCount++;
                    if (doneCount === entries.length) {
                        const msg = entries.length === 1
                            ? _('Moved "%s" to Trash').format(entries[0].displayName)
                            : _('Moved %d items to Trash').format(entries.length);
                        showToast(msg, 'user-trash-symbolic', monitorIdx);
                    }
                });
            }
            return true;
        }

        if (target.kind === 'stack' && target.path) {
            Promise.all(entries.map(e => transferEntryAsync(e, target.path, { copy: effectiveCopy })))
                .then(results => {
                    if (this._destroyed)
                        return;
                    const moved = results.filter(Boolean).length;
                    if (moved > 0) {
                        let msg;
                        if (moved === 1) {
                            msg = effectiveCopy
                                ? _('Copied "%s" to %s').format(entries[0].displayName, target.label)
                                : _('Moved "%s" to %s').format(entries[0].displayName, target.label);
                        } else {
                            msg = effectiveCopy
                                ? _('Copied %d items to %s').format(moved, target.label)
                                : _('Moved %d items to %s').format(moved, target.label);
                        }
                        showToast(msg, 'emblem-ok-symbolic', monitorIdx);
                        target.item?.model?.refresh?.();
                    }
                })
                .catch(e => {
                    if (this._destroyed)
                        return;
                    console.error('[GStacks] External drag transfer failed:', e);
                    showToast(_('Transfer failed: %s').format(e.message || e), 'dialog-error-symbolic', monitorIdx);
                });
            return true;
        }

        return false;
    }

    EndExternalDrag() {
        if (this._safetyTimerId) {
            GLib.Source.remove(this._safetyTimerId);
            this._safetyTimerId = 0;
        }
        this._lastTarget = null;
        this._lastTargetTimeUs = 0;
        this._setHighlight(null);
        this._hideBadge();
        this._unlockDocks();
    }

    destroy() {
        this._destroyed = true;
        this.EndExternalDrag();
        if (this._ownerId) {
            Gio.bus_unown_name(this._ownerId);
            this._ownerId = 0;
        }
        if (this._exported) {
            try {
                this._exported.unexport();
            } catch (_e) {
                // Ignore
            }
            this._exported = null;
        }
        this._getStackItems = null;
    }
}
