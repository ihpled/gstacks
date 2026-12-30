import GLib from 'gi://GLib';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { GStacksDBusBridge } from './dbusBridge.js';
import { DockBridge } from './dockBridge.js';
import { FolderModel } from './folderModel.js';
import { loadStacks } from './stackConfig.js';
import { StackPopupController } from './stackViews.js';
import { ThumbnailCache } from './thumbnails.js';

/**
 * GStacks — macOS-style Folder Stacks for Dash to Dock.
 */
export default class GStacksExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._models = new Map(); // id -> FolderModel
        this._modelPreloadUnsubs = new Map(); // id -> unsubFn
        this._orderedModels = [];
        this._preloadTimerId = 0;

        this._thumbnailCache = new ThumbnailCache();
        this._popupController = new StackPopupController({
            settings: this._settings,
            thumbnailCache: this._thumbnailCache,
        });

        this._syncModelsFromSettings();

        this._dockBridge = new DockBridge({
            settings: this._settings,
            getModels: () => this._orderedModels ?? [],
            thumbnailCache: this._thumbnailCache,
            popupController: this._popupController,
            onOpenPreferences: () => this.openPreferences(),
        });
        this._popupController.setStackItemsProvider(() => this._dockBridge?.getAllStackItems() ?? []);
        this._dockBridge.enable();

        this._dbusBridge = new GStacksDBusBridge({
            getStackItems: () => this._dockBridge?.getAllStackItems() ?? [],
        });
        this._dbusBridge.enable();

        this._settingsSignalId = this._settings.connect('changed::stacks', () => {
            const topologyChanged = this._syncModelsFromSettings();
            if (topologyChanged) {
                this._popupController?.close(false);
                this._dockBridge?.rebuildAll();
            }
            this._schedulePreload(300);
        });

        this._thumbSettingsSignalId = this._settings.connect('changed::show-thumbnails', () => {
            if (this._settings.get_boolean('show-thumbnails'))
                this._schedulePreload(200);
        });

        // Warm up thumbnails, icon textures, and St shaders shortly after Shell enable
        this._schedulePreload(500);
    }

    _schedulePreload(delayMs = 350) {
        if (this._preloadTimerId) {
            GLib.Source.remove(this._preloadTimerId);
            this._preloadTimerId = 0;
        }
        this._preloadTimerId = GLib.timeout_add(GLib.PRIORITY_LOW, delayMs, () => {
            this._preloadTimerId = 0;
            if (this._orderedModels)
                this._popupController?.preloadModels?.(this._orderedModels);
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Reconciles live FolderModel instances with GSettings `stacks`.
     * Returns true if stack list order/membership changed (requiring dock rebuild).
     */
    _syncModelsFromSettings() {
        const configs = loadStacks(this._settings, true);
        const newIds = configs.map(c => c.id);
        const oldIds = (this._orderedModels ?? []).map(m => m.config.id);

        const nextModels = new Map();
        const ordered = [];

        for (const cfg of configs) {
            let model = this._models.get(cfg.id);
            if (model) {
                model.updateConfig(cfg);
            } else {
                model = new FolderModel(cfg);
                const unsub = model.subscribe(() => {
                    this._schedulePreload(300);
                });
                this._modelPreloadUnsubs.set(cfg.id, unsub);
            }
            nextModels.set(cfg.id, model);
            ordered.push(model);
        }

        // Destroy removed models
        for (const [id, model] of this._models.entries()) {
            if (!nextModels.has(id)) {
                const unsub = this._modelPreloadUnsubs.get(id);
                if (unsub) {
                    unsub();
                    this._modelPreloadUnsubs.delete(id);
                }
                model.destroy();
            }
        }

        this._models = nextModels;
        this._orderedModels = ordered;

        if (newIds.length !== oldIds.length)
            return true;
        for (let i = 0; i < newIds.length; i++) {
            if (newIds[i] !== oldIds[i])
                return true;
        }
        return false;
    }

    disable() {
        if (this._preloadTimerId) {
            GLib.Source.remove(this._preloadTimerId);
            this._preloadTimerId = 0;
        }

        if (this._settingsSignalId && this._settings) {
            this._settings.disconnect(this._settingsSignalId);
            this._settingsSignalId = 0;
        }

        if (this._thumbSettingsSignalId && this._settings) {
            this._settings.disconnect(this._thumbSettingsSignalId);
            this._thumbSettingsSignalId = 0;
        }

        if (this._modelPreloadUnsubs) {
            for (const unsub of this._modelPreloadUnsubs.values())
                unsub();
            this._modelPreloadUnsubs.clear();
            this._modelPreloadUnsubs = null;
        }

        if (this._popupController) {
            this._popupController.destroy();
            this._popupController = null;
        }

        if (this._dbusBridge) {
            this._dbusBridge.destroy();
            this._dbusBridge = null;
        }

        if (this._dockBridge) {
            this._dockBridge.destroy();
            this._dockBridge = null;
        }

        if (this._models) {
            for (const model of this._models.values())
                model.destroy();
            this._models.clear();
            this._models = null;
        }
        this._orderedModels = null;

        if (this._thumbnailCache) {
            this._thumbnailCache.destroy();
            this._thumbnailCache = null;
        }

        this._settings = null;
    }
}
