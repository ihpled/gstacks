import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    DISPLAY_MODES,
    SORT_MODES,
    VIEW_MODES,
    expandPath,
    getStackLabel,
    updateStack,
} from './stackConfig.js';
import {
    PILE_CARD_STYLE_BACK,
    PILE_CARD_STYLE_FRONT,
    createSmoothCard,
} from './cardSurface.js';
import { openFolderInFiles } from './fileActions.js';
import { isThumbnailable } from './thumbnails.js';

const LABEL_SHOW_DELAY_MS = 140;
const LABEL_ANIMATION_MS = 120;
// GNOME 51+ renamed St.ButtonMask.ONE/THREE to PRIMARY/SECONDARY.
const PRIMARY_SECONDARY_BUTTON_MASK =
    (St.ButtonMask.PRIMARY ?? St.ButtonMask.ONE) |
    (St.ButtonMask.SECONDARY ?? St.ButtonMask.THREE);

const SORT_LABELS = Object.freeze({
    'name': 'Name',
    'date-modified': 'Date Modified',
    'date-created': 'Date Added',
    'kind': 'Kind',
});

const DISPLAY_LABELS = Object.freeze({
    'stack': 'Stack',
    'folder': 'Folder',
});

const VIEW_LABELS = Object.freeze({
    'auto': 'Automatic',
    'fan': 'Fan',
    'grid': 'Grid',
    'list': 'List',
});

export { openFolderInFiles };

function resolveCustomGIcon(customIcon, fallbackIcon) {
    if (!customIcon || !customIcon.trim())
        return fallbackIcon;

    const trimmed = customIcon.trim();
    if (trimmed.startsWith('/') || trimmed.startsWith('~/')) {
        const file = Gio.File.new_for_path(expandPath(trimmed));
        if (file.query_exists(null))
            return new Gio.FileIcon({ file });
    }
    return new Gio.ThemedIcon({ name: trimmed });
}

/**
 * Dock icon representing a single Folder Stack inside Dash to Dock.
 * Matches Dash to Dock's DOM structure (.dash-item-container > .overview-tile > .overview-icon)
 * so theming, padding, hover effects, and icon sizes stay natively aligned.
 */
export const StackDockItem = GObject.registerClass({
    GTypeName: 'GStacksDockItem',
}, class StackDockItem extends St.Bin {
    _init({
        model,
        settings,
        thumbnailCache,
        popupController,
        dock,
        iconSize,
        onOpenPreferences,
    }) {
        super._init({
            style_class: 'dash-item-container gstack-item-container',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._model = model;
        this._settings = settings;
        this._thumbnailCache = thumbnailCache;
        this._popupController = popupController;
        this._dock = dock;
        this._iconSize = iconSize || 48;
        this._onOpenPreferences = onOpenPreferences;

        this._destroyed = false;
        this._iconCancellable = null;
        this._labelActor = null;
        this._labelTimeoutId = 0;
        this._contextMenu = null;
        this._contextMenuManager = null;
        this._contextMenuOpenNotified = false;
        this._contextDestroyIdleId = 0;

        this._button = new St.Button({
            style_class: 'overview-tile app-well-app gstack-tile',
            reactive: true,
            can_focus: true,
            track_hover: true,
            button_mask: PRIMARY_SECONDARY_BUTTON_MASK,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._iconBin = new St.Bin({
            style_class: 'overview-icon gstack-overview-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._button._delegate = this;
        this._iconBin._delegate = this;
        this._button.set_child(this._iconBin);
        this.set_child(this._button);

        this._button.connect('clicked', (_btn, button) => {
            this._hideLabel(false);
            if (button === Clutter.BUTTON_SECONDARY) {
                this._toggleContextMenu();
            } else {
                this._closeContextMenu();
                this._popupController.toggle(this);
            }
        });

        this._button.connect('notify::hover', () => {
            if (this._button.hover && !this._isAnyMenuOpen()) {
                this._scheduleShowLabel();
                this._popupController.preloadForItem?.(this);
            } else {
                this._hideLabel(true);
            }
        });

        this._unsubModel = this._model.subscribe((_model, meta) => {
            if (!this._destroyed) {
                this._rebuildIcon();
                if (meta?.addedCount > 0 && this._settings.get_boolean('bounce-on-new-file'))
                    this.playBounce();
            }
        });

        this._settingsSignalId = this._settings.connect('changed::show-thumbnails', () => {
            if (!this._destroyed)
                this._rebuildIcon();
        });

        this.connect('destroy', () => this._onDestroy());

        this._rebuildIcon();
    }

    get model() {
        return this._model;
    }

    get config() {
        return this._model.config;
    }

    get dock() {
        return this._dock;
    }

    get dockPosition() {
        return this._dock?.position ?? St.Side.BOTTOM;
    }

    get monitorIndex() {
        return this._dock?.monitorIndex ?? Main.layoutManager.primaryIndex;
    }

    get anchorActor() {
        return this._button;
    }

    /**
     * Exposes the stack folder as a Gio.File location so external DND bridges
     * (such as gtk4-ding's getDropTargetAppInfoDesktopFile) can drop Desktop files
     * directly onto this Stack dock icon instead of falling through to adjacent icons.
     */
    get location() {
        return Gio.File.new_for_path(expandPath(this._model.config.path));
    }

    setActiveState(active) {
        if (this._destroyed)
            return;
        if (active) {
            this._hideLabel(false);
            this._button.add_style_class_name('focused');
        } else {
            this._button.remove_style_class_name('focused');
        }
    }

    setDropHighlight(active) {
        if (this._destroyed)
            return;
        if (active)
            this._button.add_style_class_name('gstack-drop-target');
        else
            this._button.remove_style_class_name('gstack-drop-target');
    }

    /**
     * Plays a macOS-style two-hop bounce on the dock icon when new files arrive.
     */
    playBounce() {
        if (this._destroyed || !this._iconBin || !this._button.mapped)
            return;

        const prop = (this.dockPosition === St.Side.LEFT || this.dockPosition === St.Side.RIGHT)
            ? 'translation_x'
            : 'translation_y';
        const sign = (this.dockPosition === St.Side.TOP || this.dockPosition === St.Side.LEFT) ? 1 : -1;

        this._iconBin.remove_all_transitions();
        this._iconBin[prop] = 0;

        this._iconBin.ease({
            [prop]: sign * 14,
            duration: 135,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._destroyed || !this._iconBin)
                    return;
                this._iconBin.ease({
                    [prop]: 0,
                    duration: 135,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => {
                        if (this._destroyed || !this._iconBin)
                            return;
                        this._iconBin.ease({
                            [prop]: sign * 7,
                            duration: 95,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                            onComplete: () => {
                                if (this._destroyed || !this._iconBin)
                                    return;
                                this._iconBin.ease({
                                    [prop]: 0,
                                    duration: 95,
                                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                                });
                            },
                        });
                    },
                });
            },
        });
    }

    setIconSize(size) {
        if (this._destroyed || !size || size === this._iconSize)
            return;
        this._iconSize = size;
        this._rebuildIcon();
    }

    _isAnyMenuOpen() {
        if (this._contextMenu?.isOpen)
            return true;
        return this._popupController.isOpenFor(this);
    }

    _rebuildIcon() {
        if (this._destroyed)
            return;

        if (this._iconCancellable)
            this._iconCancellable.cancel();
        this._iconCancellable = new Gio.Cancellable();
        const cancellable = this._iconCancellable;

        const size = Math.max(24, this._iconSize);
        const cfg = this._model.config;
        const entries = this._model.entries;
        const showThumbs = this._settings.get_boolean('show-thumbnails');

        const wrapWithBadge = baseActor => {
            if (!cfg.showBadge || entries.length === 0)
                return baseActor;

            const wrapper = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                width: size,
                height: size,
            });
            wrapper.add_child(baseActor);

            const badge = new St.Label({
                text: entries.length > 99 ? '99+' : String(entries.length),
                style_class: 'gstack-count-badge',
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
                x_expand: true,
                y_expand: true,
            });
            wrapper.add_child(badge);
            return wrapper;
        };

        if (cfg.displayAs === 'folder' || entries.length === 0) {
            const folderIcon = new St.Icon({
                gicon: resolveCustomGIcon(cfg.customIcon, this._model.folderIcon),
                icon_size: size,
                style_class: 'gstack-folder-icon',
            });
            this._iconBin.set_child(wrapWithBadge(folderIcon));
            return;
        }

        // macOS-style layered "Stack" icon: up to 3 top items piled with slight cascade & tilt
        const stackRoot = new St.Widget({
            style_class: 'gstack-pile-icon',
            layout_manager: new Clutter.FixedLayout(),
            width: size,
            height: size,
        });

        const topEntries = entries.slice(0, 3);
        const count = topEntries.length;

        // Layer specs from front (0) to back (2)
        const specs = [
            { scale: 0.84, dx: 0, dy: Math.round(size * 0.08), angle: 0, opacity: 255 },
            { scale: 0.78, dx: Math.round(size * 0.05), dy: Math.round(-size * 0.02), angle: 6, opacity: 235 },
            { scale: 0.72, dx: Math.round(-size * 0.06), dy: Math.round(-size * 0.09), angle: -7, opacity: 210 },
        ];

        // Add back-to-front so index 0 (newest/first item) sits cleanly on top
        for (let i = count - 1; i >= 0; i--) {
            const entry = topEntries[i];
            const spec = specs[i];
            const cardSize = Math.max(18, Math.round(size * spec.scale));
            const x = Math.round((size - cardSize) / 2 + spec.dx);
            const y = Math.round((size - cardSize) / 2 + spec.dy);

            const smoothCard = createSmoothCard({
                size: cardSize,
                angle: spec.angle,
                maxAngle: 8,
                radius: 6,
                style: i === 0 ? PILE_CARD_STYLE_FRONT : PILE_CARD_STYLE_BACK,
                styleClass: i === 0
                    ? 'gstack-pile-card gstack-pile-card-front'
                    : 'gstack-pile-card gstack-pile-card-back',
                x,
                y,
                opacity: spec.opacity,
            });
            const card = smoothCard.actor;

            const innerSize = Math.max(14, cardSize - 4);
            const cachedThumb = (showThumbs && isThumbnailable(entry))
                ? this._thumbnailCache.getCachedThumbnail(entry, Math.max(48, innerSize * 2))
                : null;

            if (cachedThumb) {
                smoothCard.setChild(this._createCardThumbActor(cachedThumb, innerSize));
            } else {
                const fallback = new St.Icon({
                    gicon: entry.icon,
                    icon_size: Math.round(innerSize * 0.85),
                });
                smoothCard.setChild(fallback);

                if (showThumbs && isThumbnailable(entry)) {
                    this._loadCardThumb(smoothCard, entry, innerSize, cancellable);
                }
            }

            stackRoot.add_child(card);
        }

        this._iconBin.set_child(wrapWithBadge(stackRoot));
    }

    _createCardThumbActor(thumb, size) {
        const scale = Math.min(size / thumb.width, size / thumb.height);
        const pad = thumb.pad || 0;
        const drawW = Math.max(12, Math.round((thumb.width + pad * 2) * scale));
        const drawH = Math.max(12, Math.round((thumb.height + pad * 2) * scale));

        const img = new St.Widget({
            style_class: 'gstack-pile-thumb',
            width: drawW,
            height: drawH,
            content: thumb.content,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
        });
        img.set_content_scaling_filters(
            Clutter.ScalingFilter.TRILINEAR,
            Clutter.ScalingFilter.LINEAR
        );
        return img;
    }

    async _loadCardThumb(smoothCard, entry, size, cancellable) {
        let alive = true;
        smoothCard.actor.connect('destroy', () => {
            alive = false;
        });

        const apply = async () => {
            const thumb = await this._thumbnailCache.loadThumbnail(
                entry,
                Math.max(48, size * 2),
                cancellable,
                () => {
                    if (alive && !this._destroyed && !cancellable.is_cancelled())
                        apply();
                }
            );
            if (!thumb || !alive || this._destroyed || cancellable.is_cancelled())
                return;

            smoothCard.setChild(this._createCardThumbActor(thumb, size));
        };

        apply();
    }

    // -------------------------------------------------------------------------
    // Hover Label (.dash-label matching Dash to Dock)
    // -------------------------------------------------------------------------

    _scheduleShowLabel() {
        if (this._labelTimeoutId) {
            GLib.source_remove(this._labelTimeoutId);
            this._labelTimeoutId = 0;
        }
        this._labelTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LABEL_SHOW_DELAY_MS, () => {
            this._labelTimeoutId = 0;
            if (!this._destroyed && this._button.hover && !this._isAnyMenuOpen())
                this._showLabel();
            return GLib.SOURCE_REMOVE;
        });
    }

    _showLabel() {
        if (this._destroyed || !this._button.mapped)
            return;

        if (!this._labelActor) {
            this._labelActor = new St.Label({
                style_class: 'dash-label gstack-dock-label',
            });
            Main.uiGroup.add_child(this._labelActor);
        }

        const count = this._model.entries.length;
        const title = getStackLabel(this._model.config);
        this._labelActor.set_text(count > 0 ? `${title} (${count})` : title);
        this._labelActor.opacity = 0;
        this._labelActor.show();

        const [stageX, stageY] = this._button.get_transformed_position();
        const [itemW, itemH] = this._button.get_transformed_size();
        const [, natW] = this._labelActor.get_preferred_width(-1);
        const [, natH] = this._labelActor.get_preferred_height(-1);
        const monitor = Main.layoutManager.monitors[this.monitorIndex] || Main.layoutManager.primaryMonitor;
        const gap = 10;

        let x = stageX + Math.round((itemW - natW) / 2);
        let y = stageY - natH - gap;

        switch (this.dockPosition) {
        case St.Side.TOP:
            y = stageY + itemH + gap;
            break;
        case St.Side.LEFT:
            x = stageX + itemW + gap;
            y = stageY + Math.round((itemH - natH) / 2);
            break;
        case St.Side.RIGHT:
            x = stageX - natW - gap;
            y = stageY + Math.round((itemH - natH) / 2);
            break;
        case St.Side.BOTTOM:
        default:
            y = stageY - natH - gap;
            break;
        }

        if (monitor) {
            x = Math.max(monitor.x + 6, Math.min(x, monitor.x + monitor.width - natW - 6));
            y = Math.max(monitor.y + 6, Math.min(y, monitor.y + monitor.height - natH - 6));
        }

        this._labelActor.set_position(Math.round(x), Math.round(y));
        this._labelActor.ease({
            opacity: 255,
            duration: LABEL_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hideLabel(animate) {
        if (this._labelTimeoutId) {
            GLib.source_remove(this._labelTimeoutId);
            this._labelTimeoutId = 0;
        }
        if (!this._labelActor)
            return;

        if (animate) {
            const label = this._labelActor;
            label.ease({
                opacity: 0,
                duration: LABEL_ANIMATION_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (label === this._labelActor)
                        label.hide();
                },
            });
        } else {
            this._labelActor.remove_all_transitions();
            this._labelActor.hide();
        }
    }

    // -------------------------------------------------------------------------
    // Right-Click macOS-style Context Menu
    // -------------------------------------------------------------------------

    _toggleContextMenu() {
        if (this._contextMenu?.isOpen) {
            this._closeContextMenu();
            return;
        }

        this._popupController.close();
        this._closeContextMenu();

        const side = this.dockPosition;
        const menu = new PopupMenu.PopupMenu(this._button, 0.5, side);
        menu.actor.add_style_class_name('app-menu gstack-context-menu');
        Main.uiGroup.add_child(menu.actor);

        const manager = new PopupMenu.PopupMenuManager(this._button);
        manager.addMenu(menu);

        this._contextMenu = menu;
        this._contextMenuManager = manager;

        this._populateContextMenu(menu);

        menu.connect('open-state-changed', (_m, isOpen) => {
            if (isOpen) {
                if (!this._contextMenuOpenNotified) {
                    this._contextMenuOpenNotified = true;
                    this._dock?.dash?.emit('menu-opened');
                }
                this.setActiveState(true);
            } else {
                this.setActiveState(false);
                if (this._contextMenuOpenNotified) {
                    this._contextMenuOpenNotified = false;
                    this._dock?.dash?.emit('menu-closed');
                }
                // Defer menu destruction so PopupMenu finishes closing cleanly
                if (this._contextDestroyIdleId)
                    GLib.source_remove(this._contextDestroyIdleId);
                this._contextDestroyIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._contextDestroyIdleId = 0;
                    if (this._contextMenu === menu)
                        this._destroyContextMenu();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });

        if (!this._contextMenuOpenNotified) {
            this._contextMenuOpenNotified = true;
            this._dock?.dash?.emit('menu-opened');
            this._dock?.showDock?.();
        }
        this.setActiveState(true);
        menu.open(BoxPointer.PopupAnimation.FULL);
    }

    _populateContextMenu(menu) {
        const cfg = this._model.config;
        const stackId = cfg.id;

        // Title header
        const titleItem = new PopupMenu.PopupMenuItem(getStackLabel(cfg), {
            reactive: false,
            style_class: 'gstack-menu-header',
        });
        menu.addMenuItem(titleItem);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Sort By
        const sortHeader = new PopupMenu.PopupMenuItem(_('Sort by'), {
            reactive: false,
            style_class: 'gstack-menu-section-title',
        });
        menu.addMenuItem(sortHeader);

        for (const mode of SORT_MODES) {
            const item = new PopupMenu.PopupMenuItem(_(SORT_LABELS[mode]));
            item.setOrnament(cfg.sortBy === mode ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                const sortDescending = mode === 'name' || mode === 'kind' ? false : true;
                updateStack(this._settings, stackId, { sortBy: mode, sortDescending });
            });
            menu.addMenuItem(item);
        }

        const descItem = new PopupMenu.PopupSwitchMenuItem(_('Reverse Order'), cfg.sortDescending);
        descItem.connect('toggled', (_item, state) => {
            updateStack(this._settings, stackId, { sortDescending: state });
        });
        menu.addMenuItem(descItem);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Display As
        const displayHeader = new PopupMenu.PopupMenuItem(_('Display as'), {
            reactive: false,
            style_class: 'gstack-menu-section-title',
        });
        menu.addMenuItem(displayHeader);

        for (const mode of DISPLAY_MODES) {
            const item = new PopupMenu.PopupMenuItem(_(DISPLAY_LABELS[mode]));
            item.setOrnament(cfg.displayAs === mode ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                updateStack(this._settings, stackId, { displayAs: mode });
            });
            menu.addMenuItem(item);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // View Content As
        const viewHeader = new PopupMenu.PopupMenuItem(_('View content as'), {
            reactive: false,
            style_class: 'gstack-menu-section-title',
        });
        menu.addMenuItem(viewHeader);

        for (const mode of VIEW_MODES) {
            const item = new PopupMenu.PopupMenuItem(_(VIEW_LABELS[mode]));
            item.setOrnament(cfg.viewMode === mode ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                updateStack(this._settings, stackId, { viewMode: mode });
            });
            menu.addMenuItem(item);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Open in Files
        const openItem = new PopupMenu.PopupMenuItem(_('Open in Files'));
        openItem.connect('activate', () => {
            openFolderInFiles(cfg.path);
        });
        menu.addMenuItem(openItem);

        // Preferences
        if (this._onOpenPreferences) {
            const prefsItem = new PopupMenu.PopupMenuItem(_('GStacks Preferences…'));
            prefsItem.connect('activate', () => {
                this._onOpenPreferences();
            });
            menu.addMenuItem(prefsItem);
        }
    }

    _closeContextMenu() {
        if (this._contextMenu?.isOpen)
            this._contextMenu.close(BoxPointer.PopupAnimation.NONE);
        this._destroyContextMenu();
    }

    _destroyContextMenu() {
        if (this._contextDestroyIdleId) {
            GLib.source_remove(this._contextDestroyIdleId);
            this._contextDestroyIdleId = 0;
        }
        if (this._contextMenuOpenNotified) {
            this._contextMenuOpenNotified = false;
            this._dock?.dash?.emit('menu-closed');
        }
        if (this._contextMenu) {
            this._contextMenu.destroy();
            this._contextMenu = null;
        }
        this._contextMenuManager = null;
    }

    _onDestroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._popupController?.isOpenFor(this))
            this._popupController.close(false);

        this._closeContextMenu();
        this._hideLabel(false);

        if (this._labelActor) {
            this._labelActor.destroy();
            this._labelActor = null;
        }

        if (this._iconCancellable) {
            this._iconCancellable.cancel();
            this._iconCancellable = null;
        }

        if (this._unsubModel) {
            this._unsubModel();
            this._unsubModel = null;
        }

        if (this._settingsSignalId && this._settings) {
            this._settings.disconnect(this._settingsSignalId);
            this._settingsSignalId = 0;
        }
    }
});
