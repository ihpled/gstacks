import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { StackDockItem } from './stackIcon.js';

/**
 * Discovers Dash to Dock (and Ubuntu Dock) instances on Main.layoutManager.uiGroup
 * and injects native-styled Stack items into each dock (either in a sibling
 * container in dash._boxContainer for 'start'/'end', or directly in dash._box
 * right before Dash to Dock's Trash icon for 'before-trash').
 *
 * Handles multi-monitor setups, dock position changes, screen lock/unlock rebuilds,
 * and arbitrary enable/disable ordering between Dash to Dock and GStacks.
 */
export class DockBridge {
    constructor({ settings, getModels, thumbnailCache, popupController, onOpenPreferences }) {
        this._settings = settings;
        this._getModels = getModels;
        this._thumbnailCache = thumbnailCache;
        this._popupController = popupController;
        this._onOpenPreferences = onOpenPreferences;

        this._attachedDocks = new Map(); // dock -> record
        this._uiGroupSignals = [];
        this._settingsSignals = [];
        this._scanIdleId = 0;
        this._destroyed = false;
    }

    enable() {
        const uiGroup = Main.layoutManager.uiGroup;

        this._uiGroupSignals.push(
            uiGroup.connect('child-added', (_parent, actor) => {
                if (this._isDashToDock(actor))
                    this._scheduleScan();
            }),
            uiGroup.connect('child-removed', (_parent, actor) => {
                if (this._attachedDocks.has(actor))
                    this._detachDock(actor);
            })
        );

        for (const key of ['dock-placement', 'show-separator']) {
            this._settingsSignals.push(
                this._settings.connect(`changed::${key}`, () => {
                    this.rebuildAll();
                })
            );
        }

        this._scanAndAttach();
        // Second deferred scan in case Dash to Dock finishes initializing right after us
        this._scheduleScan();
    }

    _isDashToDock(actor) {
        if (!actor)
            return false;
        return actor.name === 'dashtodockContainer' &&
            !!actor.dash &&
            !!actor.dash._boxContainer &&
            !!actor.dash._box;
    }

    _isTrashContainer(actor) {
        if (!actor || actor.animatingOut)
            return false;
        const tile = actor.child;
        if (!tile)
            return false;
        const app = tile._delegate?.app ?? tile.app;
        if (!app)
            return false;
        if (app.isTrash)
            return true;
        const uri = app.location?.get_uri?.() ?? '';
        if (uri.startsWith('trash:'))
            return true;
        const appId = (app.get_id?.() || '').toLowerCase();
        return appId.includes('trash');
    }

    _findTrashContainer(dash) {
        if (!dash?._box)
            return null;
        for (const child of dash._box.get_children()) {
            if (this._isTrashContainer(child))
                return child;
        }
        return null;
    }

    _isOwnActor(record, actor) {
        return !!actor && (actor === record.separator || record.items.includes(actor));
    }

    _scheduleScan() {
        if (this._destroyed || this._scanIdleId)
            return;

        this._scanIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._scanIdleId = 0;
            if (!this._destroyed)
                this._scanAndAttach();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleReposition(record) {
        if (this._destroyed || record.repositionIdleId)
            return;

        record.repositionIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            record.repositionIdleId = 0;
            if (!this._destroyed && this._attachedDocks.has(record.dock))
                this._syncBeforeTrashPosition(record);
            return GLib.SOURCE_REMOVE;
        });
    }

    _scanAndAttach() {
        const uiGroup = Main.layoutManager.uiGroup;
        if (!uiGroup)
            return;

        const currentDocks = new Set();
        for (const child of uiGroup.get_children()) {
            if (this._isDashToDock(child)) {
                currentDocks.add(child);
                if (!this._attachedDocks.has(child))
                    this._attachDock(child);
            }
        }

        // Clean up any stale dock references
        for (const dock of Array.from(this._attachedDocks.keys())) {
            if (!currentDocks.has(dock))
                this._detachDock(dock);
        }
    }

    _attachDock(dock) {
        if (this._destroyed || this._attachedDocks.has(dock))
            return;

        const { dash } = dock;
        const boxContainer = dash._boxContainer;
        const isHorizontal = !!dock.isHorizontal;

        const container = new St.BoxLayout({
            name: 'gstacksDockContainer',
            style_class: 'gstack-dock-container',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: false,
            y_expand: false,
        });

        if (container.orientation !== undefined) {
            container.orientation = isHorizontal
                ? Clutter.Orientation.HORIZONTAL
                : Clutter.Orientation.VERTICAL;
        } else {
            container.vertical = !isHorizontal;
        }

        const record = {
            dock,
            dash,
            boxContainer,
            isHorizontal,
            container,
            separator: null,
            items: [],
            dashSignals: [],
            boxSignals: [],
            repositionIdleId: 0,
            repositioning: false,
            dockDestroyId: 0,
        };

        this._insertContainer(record);

        record.dashSignals.push(
            dash.connect('icon-size-changed', () => {
                this._syncIconSizes(record);
            })
        );

        const childAddedSig = GObject.signal_lookup('child-added', dash._box)
            ? 'child-added' : 'actor-added';
        const childRemovedSig = GObject.signal_lookup('child-removed', dash._box)
            ? 'child-removed' : 'actor-removed';

        const onBoxMutated = (_parent, actor) => {
            if (this._destroyed || record.repositioning)
                return;
            if (this._isOwnActor(record, actor) || actor === dash._dragPlaceholder)
                return;
            if (this._settings.get_string('dock-placement') === 'before-trash')
                this._scheduleReposition(record);
        };

        record.boxSignals.push(
            dash._box.connect(childAddedSig, onBoxMutated),
            dash._box.connect(childRemovedSig, onBoxMutated)
        );

        record.dockDestroyId = dock.connect('destroy', () => {
            this._detachDock(dock, true);
        });

        this._attachedDocks.set(dock, record);
        this._populateDock(record);
    }

    _insertContainer(record) {
        const { boxContainer, dash, container } = record;
        if (container.get_parent() === boxContainer)
            boxContainer.remove_child(container);

        const placement = this._settings.get_string('dock-placement');
        if (placement === 'before-trash') {
            container.hide();
            return;
        }

        if (placement === 'start') {
            boxContainer.insert_child_below(container, dash._box);
        } else {
            boxContainer.insert_child_above(container, dash._box);
        }
    }

    _populateDock(record) {
        const { container, dock, dash, isHorizontal } = record;

        if (record.repositionIdleId) {
            GLib.Source.remove(record.repositionIdleId);
            record.repositionIdleId = 0;
        }

        // Destroy existing stack items & separator cleanly (from container or dash._box)
        record.repositioning = true;
        try {
            for (const item of record.items)
                item.destroy();
            record.items = [];

            if (record.separator) {
                record.separator.destroy();
                record.separator = null;
            }
        } finally {
            record.repositioning = false;
        }

        const models = this._getModels();
        if (!models || models.length === 0) {
            container.hide();
            return;
        }

        const placement = this._settings.get_string('dock-placement');
        const showSeparator = this._settings.get_boolean('show-separator');
        const iconSize = dash.iconSize || 48;

        const createSeparator = () => new St.Widget({
            style_class: 'dash-separator gstack-separator',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            width: isHorizontal ? 1 : iconSize,
            height: isHorizontal ? iconSize : 1,
        });

        if (placement === 'before-trash') {
            container.hide();

            if (showSeparator)
                record.separator = createSeparator();

            for (const model of models) {
                const item = new StackDockItem({
                    model,
                    settings: this._settings,
                    thumbnailCache: this._thumbnailCache,
                    popupController: this._popupController,
                    dock,
                    iconSize,
                    onOpenPreferences: this._onOpenPreferences,
                });
                record.items.push(item);
            }

            this._syncBeforeTrashPosition(record);
            return;
        }

        container.show();

        if (showSeparator && placement !== 'start') {
            record.separator = createSeparator();
            container.add_child(record.separator);
        }

        for (const model of models) {
            const item = new StackDockItem({
                model,
                settings: this._settings,
                thumbnailCache: this._thumbnailCache,
                popupController: this._popupController,
                dock,
                iconSize,
                onOpenPreferences: this._onOpenPreferences,
            });
            record.items.push(item);
            container.add_child(item);
        }

        if (showSeparator && placement === 'start') {
            record.separator = createSeparator();
            container.add_child(record.separator);
        }
    }

    /**
     * Places the stack separator and items directly inside dash._box immediately
     * before Dash to Dock's Trash icon (or at the end of dash._box if Trash is
     * hidden), avoiding a duplicate separator right after dash._separator.
     */
    _syncBeforeTrashPosition(record) {
        if (this._destroyed || this._settings.get_string('dock-placement') !== 'before-trash')
            return;

        const { dash } = record;
        const box = dash?._box;
        if (!box || box.is_destroyed?.())
            return;

        const ownActors = record.separator
            ? [record.separator, ...record.items]
            : [...record.items];
        if (ownActors.length === 0)
            return;

        const trashActor = this._findTrashContainer(dash);

        record.repositioning = true;
        try {
            // Check if every actor is already attached to dash._box in exact position
            const children = box.get_children();
            const targetStart = trashActor
                ? children.indexOf(trashActor) - ownActors.length
                : children.length - ownActors.length;

            let alreadyAligned = targetStart >= 0;
            if (alreadyAligned) {
                for (let i = 0; i < ownActors.length; i++) {
                    if (children[targetStart + i] !== ownActors[i]) {
                        alreadyAligned = false;
                        break;
                    }
                }
            }

            if (!alreadyAligned) {
                for (const actor of ownActors) {
                    const parent = actor.get_parent();
                    if (parent !== box) {
                        parent?.remove_child(actor);
                        if (trashActor)
                            box.insert_child_below(actor, trashActor);
                        else
                            box.add_child(actor);
                    } else if (trashActor) {
                        box.set_child_below_sibling(actor, trashActor);
                    } else {
                        box.set_child_above_sibling(actor, null);
                    }
                }
            }

            // Avoid rendering two adjacent separators when Dash to Dock's own
            // separator sits immediately before our stacks (e.g. Favorites | Stacks Trash)
            if (record.separator) {
                const updatedChildren = box.get_children();
                const firstIdx = updatedChildren.indexOf(ownActors[0]);
                let prevVisible = null;
                for (let i = firstIdx - 1; i >= 0; i--) {
                    const c = updatedChildren[i];
                    if (!c.visible || c.animatingOut)
                        continue;
                    prevVisible = c;
                    break;
                }
                const shouldShowSep = !!prevVisible &&
                    prevVisible !== dash._separator &&
                    !prevVisible.has_style_class_name?.('dash-separator');
                record.separator.visible = shouldShowSep;
            }
        } finally {
            record.repositioning = false;
        }
    }

    _syncIconSizes(record) {
        if (this._destroyed)
            return;

        const iconSize = record.dash.iconSize || 48;
        for (const item of record.items)
            item.setIconSize(iconSize);

        if (record.separator) {
            if (record.isHorizontal) {
                record.separator.height = iconSize;
            } else {
                record.separator.width = iconSize;
            }
        }
    }

    getAllStackItems() {
        const result = [];
        for (const record of this._attachedDocks.values()) {
            for (const item of record.items)
                result.push(item);
        }
        return result;
    }

    rebuildAll() {
        if (this._destroyed)
            return;

        for (const record of this._attachedDocks.values()) {
            this._insertContainer(record);
            this._populateDock(record);
        }
    }

    _detachDock(dock, dockAlreadyDestroying = false) {
        const record = this._attachedDocks.get(dock);
        if (!record)
            return;

        this._attachedDocks.delete(dock);

        if (record.repositionIdleId) {
            GLib.Source.remove(record.repositionIdleId);
            record.repositionIdleId = 0;
        }

        if (!dockAlreadyDestroying) {
            if (record.dockDestroyId) {
                try {
                    dock.disconnect(record.dockDestroyId);
                } catch (_e) {
                    // Ignore
                }
            }
            for (const id of record.dashSignals) {
                try {
                    record.dash.disconnect(id);
                } catch (_e) {
                    // Ignore
                }
            }
            for (const id of record.boxSignals) {
                try {
                    record.dash?._box?.disconnect(id);
                } catch (_e) {
                    // Ignore
                }
            }
            record.repositioning = true;
            try {
                for (const item of record.items) {
                    try {
                        if (!item.is_destroyed?.())
                            item.destroy();
                    } catch (_e) {
                        // Ignore
                    }
                }
                if (record.separator) {
                    try {
                        if (!record.separator.is_destroyed?.())
                            record.separator.destroy();
                    } catch (_e) {
                        // Ignore
                    }
                }
                if (record.container) {
                    try {
                        if (!record.container.is_destroyed?.())
                            record.container.destroy();
                    } catch (_e) {
                        // Ignore
                    }
                }
            } finally {
                record.repositioning = false;
            }
        }

        record.items = [];
        record.separator = null;
        record.dashSignals = [];
        record.boxSignals = [];
    }

    destroy() {
        this._destroyed = true;

        if (this._scanIdleId) {
            GLib.Source.remove(this._scanIdleId);
            this._scanIdleId = 0;
        }

        const uiGroup = Main.layoutManager.uiGroup;
        for (const id of this._uiGroupSignals) {
            try {
                uiGroup?.disconnect(id);
            } catch (_e) {
                // Ignore
            }
        }
        this._uiGroupSignals = [];

        for (const id of this._settingsSignals) {
            try {
                this._settings?.disconnect(id);
            } catch (_e) {
                // Ignore
            }
        }
        this._settingsSignals = [];

        for (const dock of Array.from(this._attachedDocks.keys()))
            this._detachDock(dock);

        this._settings = null;
        this._getModels = null;
        this._thumbnailCache = null;
        this._popupController = null;
        this._onOpenPreferences = null;
    }
}
