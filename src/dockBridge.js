import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { StackDockItem } from './stackIcon.js';

/**
 * Discovers Dash to Dock (and Ubuntu Dock) instances on Main.layoutManager.uiGroup
 * and injects a native-styled Stacks container into each dock's dash._boxContainer.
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

        this._attachedDocks = new Map(); // dock -> { container, separator, items[], signalIds[] }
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
            dockDestroyId: 0,
        };

        this._insertContainer(record);

        record.dashSignals.push(
            dash.connect('icon-size-changed', () => {
                this._syncIconSizes(record);
            })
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
        if (placement === 'start') {
            boxContainer.insert_child_below(container, dash._box);
        } else {
            boxContainer.insert_child_above(container, dash._box);
        }
    }

    _populateDock(record) {
        const { container, dock, dash, isHorizontal } = record;

        // Destroy existing stack items & separator cleanly
        for (const item of record.items)
            item.destroy();
        record.items = [];

        if (record.separator) {
            record.separator.destroy();
            record.separator = null;
        }

        const models = this._getModels();
        if (!models || models.length === 0) {
            container.hide();
            return;
        }

        container.show();

        const placement = this._settings.get_string('dock-placement');
        const showSeparator = this._settings.get_boolean('show-separator');
        const iconSize = dash.iconSize || 48;

        const createSeparator = () => {
            const sep = new St.Widget({
                style_class: 'dash-separator gstack-separator',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                width: isHorizontal ? 1 : iconSize,
                height: isHorizontal ? iconSize : 1,
            });
            return sep;
        };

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
        }

        record.items = [];
        record.separator = null;
    }

    destroy() {
        this._destroyed = true;

        if (this._scanIdleId) {
            GLib.source_remove(this._scanIdleId);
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
    }
}
