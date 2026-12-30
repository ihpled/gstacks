import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    FAN_CARD_STYLE,
    FAN_CARD_STYLE_ACTIVE,
    FAN_CARD_STYLE_MORE,
    createSmoothCard,
} from './cardSurface.js';
import {
    attachDragOut,
    cancelQuickLookWatch,
    cleanupQuickLook,
    copyPath,
    getEventActor,
    initFileActions,
    launchEntry,
    openFolderInFiles,
    quickLookEntry,
    revealInFiles,
    trashEntryAsync,
    updateQuickLookEntry,
} from './fileActions.js';
import { listDirectoryAsync } from './folderModel.js';
import { expandPath, getStackLabel, updateStack } from './stackConfig.js';

const FAN_ICON_SIZE = 54;
const FAN_STEP_Y = 66;
const LIST_ICON_SIZE = 28;
const POPUP_MARGIN = 14;
const UI_WARMUP_SYMBOLIC_ICONS = Object.freeze([
    'folder-open-symbolic',
    'view-grid-symbolic',
    'view-list-symbolic',
    'view-continuous-symbolic',
    'go-next-symbolic',
    'go-previous-symbolic',
    'edit-find-symbolic',
    'window-close-symbolic',
]);
const UI_WARMUP_GLYPH_SAMPLE =
    'AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVvWwXxYyZz0123456789._-() ';
// GNOME 51+ renamed St.ButtonMask.ONE/THREE to PRIMARY/SECONDARY.
const PRIMARY_SECONDARY_BUTTON_MASK =
    (St.ButtonMask.PRIMARY ?? St.ButtonMask.ONE) |
    (St.ButtonMask.SECONDARY ?? St.ButtonMask.THREE);

// Matches Gtk.DirectionType enum values emitted by Sushi's SelectionEvent(u) signal
const SUSHI_DIR_TAB_FORWARD = 0;
const SUSHI_DIR_TAB_BACKWARD = 1;
const SUSHI_DIR_UP = 2;
const SUSHI_DIR_DOWN = 3;
const SUSHI_DIR_LEFT = 4;
const SUSHI_DIR_RIGHT = 5;

/**
 * Creates a vertical St.BoxLayout across GNOME 45–51 (orientation vs deprecated vertical).
 */
function createVerticalBox(params = {}) {
    const box = new St.BoxLayout(params);
    if (box.orientation !== undefined)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

/**
 * Checks whether a Clutter.StageView overlaps the given stage coordinates.
 * Falls back to true on GNOME versions or views without get_layout().
 */
function stageViewContainsPoint(view, x, y) {
    try {
        const layout = view?.get_layout?.();
        if (!layout)
            return true;
        return x >= layout.x && x < layout.x + layout.width &&
            y >= layout.y && y < layout.y + layout.height;
    } catch (_e) {
        return true;
    }
}

/**
 * Formats a unix timestamp (seconds) into a compact human-readable string.
 */
function formatShortDate(epochSeconds) {
    if (!epochSeconds)
        return '';

    try {
        const dt = GLib.DateTime.new_from_unix_local(epochSeconds);
        if (!dt)
            return '';

        const now = GLib.DateTime.new_now_local();
        if (dt.get_year() === now.get_year() &&
            dt.get_month() === now.get_month() &&
            dt.get_day_of_month() === now.get_day_of_month()) {
            return dt.format('%H:%M');
        }
        if (dt.get_year() === now.get_year())
            return dt.format('%d %b');
        return dt.format('%d/%m/%y');
    } catch (_e) {
        return '';
    }
}

/**
 * Scrolls an St.ScrollView just enough to keep `actor` visible.
 */
function ensureActorVisible(scrollView, actor) {
    if (!scrollView || !actor || !actor.mapped)
        return;

    const adj = scrollView.vadjustment ?? scrollView.vscroll?.adjustment;
    if (!adj)
        return;

    try {
        const [, scrollY] = scrollView.get_transformed_position();
        const [, scrollH] = scrollView.get_transformed_size();
        const [, actorY] = actor.get_transformed_position();
        const [, actorH] = actor.get_transformed_size();

        const relTop = actorY - scrollY;
        const relBottom = relTop + actorH;
        const pad = 10;

        if (relTop < pad) {
            adj.value = Math.max(0, adj.value + relTop - pad);
        } else if (relBottom > scrollH - pad) {
            adj.value = Math.min(
                Math.max(0, adj.upper - adj.page_size),
                adj.value + (relBottom - (scrollH - pad))
            );
        }
    } catch (_e) {
        // Ignore allocation edge cases
    }
}

/**
 * Compact floating action menu shown on right-clicking an individual file/folder
 * inside Grid, List, or Fan views.
 */
class EntryActionPopover {
    constructor({
        parentGroup,
        entry,
        x,
        y,
        monitor,
        thumbnailCache,
        monitorIndex,
        onActionDone,
        onQuickLook,
        onTrashed,
    }) {
        this._destroyed = false;
        this._box = createVerticalBox({
            style_class: 'popup-menu-content gstack-entry-menu',
            reactive: true,
        });

        const addAction = (label, iconName, callback, extraClass = '') => {
            const btn = new St.Button({
                style_class: `gstack-entry-menu-item ${extraClass}`.trim(),
                reactive: true,
                can_focus: true,
                x_expand: true,
            });
            const row = new St.BoxLayout({
                style_class: 'gstack-entry-menu-row',
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.add_child(new St.Icon({
                icon_name: iconName,
                icon_size: 14,
                style_class: 'gstack-entry-menu-icon',
            }));
            row.add_child(new St.Label({
                text: label,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            btn.set_child(row);
            btn.connect('clicked', () => {
                this.destroy();
                callback();
            });
            this._box.add_child(btn);
        };

        addAction(entry.isDir ? _('Open in Files') : _('Open'), 'document-open-symbolic', () => {
            launchEntry(entry);
            onActionDone?.(true);
        });

        if (!entry.isDir) {
            addAction(_('Quick Look'), 'view-reveal-symbolic', () => {
                if (onQuickLook)
                    onQuickLook(entry);
                else
                    quickLookEntry(entry, thumbnailCache, monitorIndex);
                onActionDone?.(false);
            });
        }

        addAction(_('Show in Files'), 'folder-open-symbolic', () => {
            revealInFiles(entry);
            onActionDone?.(true);
        });

        addAction(_('Copy Path'), 'edit-copy-symbolic', () => {
            copyPath(entry);
            onActionDone?.(false);
        });

        addAction(_('Move to Trash'), 'user-trash-symbolic', () => {
            trashEntryAsync(entry, onTrashed);
        }, 'gstack-entry-menu-destructive');

        parentGroup.add_child(this._box);

        const [, natW] = this._box.get_preferred_width(-1);
        const [, natH] = this._box.get_preferred_height(-1);
        let px = Math.round(x);
        let py = Math.round(y);
        if (monitor) {
            px = Math.max(monitor.x + 8, Math.min(px, monitor.x + monitor.width - natW - 8));
            py = Math.max(monitor.y + 8, Math.min(py, monitor.y + monitor.height - natH - 8));
        }
        this._box.set_position(px, py);
    }

    containsActor(actor) {
        if (this._destroyed || !this._box || !actor)
            return false;
        return this._box === actor || this._box.contains(actor);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._box) {
            this._box.destroy();
            this._box = null;
        }
    }
}

/**
 * Grid & List view popup implemented over GNOME's native PopupMenu + BoxPointer.
 * Supports subfolder drill-down, live search filter, keyboard navigation,
 * Spacebar Quick Look, drag-out to Desktop/Stack/Trash, and right-click actions.
 */
class BoxedStackPopup {
    constructor({
        stackItem,
        settings,
        thumbnailCache,
        getStackItems,
        mode,
        initialPath = null,
        initialPathStack = null,
        initialSelectedUri = null,
        onClosed,
        onPendingDestroy,
        onPendingDestroyDone,
        onSwitchMode,
        onQuickLook = null,
    }) {
        this._stackItem = stackItem;
        this._model = stackItem.model;
        this._settings = settings;
        this._thumbnailCache = thumbnailCache;
        this._getStackItems = getStackItems;
        this._mode = mode; // 'grid' | 'list'
        this._onClosed = onClosed;
        this._onPendingDestroy = onPendingDestroy;
        this._onPendingDestroyDone = onPendingDestroyDone;
        this._onSwitchMode = onSwitchMode;
        this._onQuickLook = onQuickLook;

        this._rootPath = expandPath(this._model.config.path);
        this._pathStack = Array.isArray(initialPathStack) && initialPathStack.length > 0
            ? [...initialPathStack]
            : (initialPath && initialPath !== this._rootPath
                ? [this._rootPath, initialPath]
                : [this._rootPath]);
        this._pendingSelectedUri = initialSelectedUri;

        this._allEntries = [];
        this._renderedItems = []; // [{ actor, entry }]
        this._selectedIndex = -1;
        this._currentCols = 1;
        this._filterText = '';

        this._cancellable = null;
        this._entryPopover = null;
        this._closed = false;
        this._destroyIdleId = 0;
        this._notifiedDock = false;
        this._unsubModel = null;

        this._menu = null;
        this._menuManager = null;
        this._rootBox = null;
        this._header = null;
        this._backBtn = null;
        this._titleLabel = null;
        this._searchToggleBtn = null;
        this._searchBar = null;
        this._searchEntry = null;
        this._scrollView = null;
        this._contentBox = null;
        this._footerBtn = null;
        this._footerLabel = null;

        this._backBtnClickedId = 0;
        this._searchToggleClickedId = 0;
        this._searchTextChangedId = 0;
        this._searchActivateId = 0;
        this._footerBtnClickedId = 0;
        this._menuButtonPressId = 0;
        this._menuKeyPressId = 0;
        this._menuOpenStateId = 0;

        this._buildMenu();
    }

    get _currentPath() {
        return this._pathStack[this._pathStack.length - 1];
    }

    get _isAtRoot() {
        return this._pathStack.length === 1;
    }

    _buildMenu() {
        const anchor = this._stackItem.anchorActor;
        const side = this._stackItem.dockPosition;
        const monitorIndex = this._stackItem.monitorIndex;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitorIndex);
        const { scaleFactor } = St.ThemeContext.get_for_stage(global.stage);

        this._menu = new PopupMenu.PopupMenu(anchor, 0.5, side);
        this._menu.blockSourceEvents = true;
        this._menu.actor.add_style_class_name('gstack-popup-menu');

        const maxW = Math.max(320, Math.round(workArea.width / scaleFactor) - POPUP_MARGIN * 2);
        const maxH = Math.max(260, Math.round((workArea.height * 0.78) / scaleFactor));
        this._menu.actor.set_style(`max-width: ${maxW}px; max-height: ${maxH}px;`);
        this._maxContentHeight = Math.max(180, maxH - 120);
        this._maxPopupWidth = maxW;

        Main.uiGroup.add_child(this._menu.actor);

        this._menuManager = new PopupMenu.PopupMenuManager(anchor);
        this._menuManager.addMenu(this._menu);

        // Root container inside PopupMenu
        this._rootBox = createVerticalBox({
            style_class: `gstack-boxed-root gstack-mode-${this._mode}`,
            x_expand: true,
            y_expand: true,
        });
        this._menu.box.add_child(this._rootBox);

        // Header bar (Back + Title + Search toggle + View Switcher + Open in Files)
        this._header = new St.BoxLayout({
            style_class: 'gstack-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._backBtn = new St.Button({
            style_class: 'gstack-header-btn gstack-back-btn',
            reactive: true,
            can_focus: true,
            visible: false,
            child: new St.Icon({
                icon_name: 'go-previous-symbolic',
                icon_size: 16,
            }),
        });
        this._backBtnClickedId = this._backBtn.connect('clicked', () => this._navigateUp());
        this._header.add_child(this._backBtn);

        this._titleLabel = new St.Label({
            style_class: 'gstack-header-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._header.add_child(this._titleLabel);

        this._searchToggleBtn = new St.Button({
            style_class: 'gstack-header-btn',
            reactive: true,
            can_focus: true,
            accessible_name: _('Filter files'),
            child: new St.Icon({
                icon_name: 'edit-find-symbolic',
                icon_size: 14,
            }),
        });
        this._searchToggleClickedId = this._searchToggleBtn.connect('clicked', () => {
            if (this._searchBar.visible)
                this._hideSearchBar();
            else
                this._showSearchBar('');
        });
        this._header.add_child(this._searchToggleBtn);

        // Compact view-mode toggle buttons
        const modeBox = new St.BoxLayout({
            style_class: 'gstack-mode-switcher',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const addModeBtn = (targetMode, iconName, accessibleName) => {
            const btn = new St.Button({
                style_class: `gstack-mode-btn${this._mode === targetMode ? ' active' : ''}`,
                reactive: true,
                can_focus: true,
                accessible_name: accessibleName,
                child: new St.Icon({ icon_name: iconName, icon_size: 14 }),
            });
            btn.connect('clicked', () => {
                if (targetMode === this._mode)
                    return;
                updateStack(this._settings, this._model.config.id, { viewMode: targetMode });
                this._onSwitchMode?.(targetMode, this._currentPath);
            });
            modeBox.add_child(btn);
        };

        addModeBtn('fan', 'view-continuous-symbolic', _('Fan view'));
        addModeBtn('grid', 'view-grid-symbolic', _('Grid view'));
        addModeBtn('list', 'view-list-symbolic', _('List view'));
        this._header.add_child(modeBox);

        const openFilesBtn = new St.Button({
            style_class: 'gstack-header-btn',
            reactive: true,
            can_focus: true,
            accessible_name: _('Open in Files'),
            child: new St.Icon({
                icon_name: 'folder-open-symbolic',
                icon_size: 15,
            }),
        });
        openFilesBtn.connect('clicked', () => {
            openFolderInFiles(this._currentPath);
            this.close();
        });
        this._header.add_child(openFilesBtn);

        this._rootBox.add_child(this._header);

        // Live type-ahead search bar (revealed on typing or Ctrl+F)
        this._searchBar = new St.BoxLayout({
            style_class: 'gstack-search-bar',
            x_expand: true,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._searchEntry = new St.Entry({
            style_class: 'gstack-search-entry',
            hint_text: _('Type to filter…'),
            can_focus: true,
            x_expand: true,
        });
        this._searchTextChangedId = this._searchEntry.clutter_text.connect('text-changed', () => {
            const nextText = this._searchEntry.get_text().trim();
            if (nextText !== this._filterText) {
                this._filterText = nextText;
                this._renderFilteredEntries();
            }
        });
        this._searchActivateId = this._searchEntry.clutter_text.connect('activate', () => {
            this._activateSelected();
        });

        const clearSearchBtn = new St.Button({
            style_class: 'gstack-search-clear-btn',
            reactive: true,
            can_focus: false,
            child: new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 13 }),
        });
        clearSearchBtn.connect('clicked', () => this._hideSearchBar());

        this._searchBar.add_child(this._searchEntry);
        this._searchBar.add_child(clearSearchBtn);
        this._rootBox.add_child(this._searchBar);

        // Scrollable content area
        this._scrollView = new St.ScrollView({
            style_class: 'gstack-scrollview',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        this._scrollView.set_style(`max-height: ${this._maxContentHeight}px;`);

        this._contentBox = createVerticalBox({
            style_class: 'gstack-content-box',
            x_expand: true,
        });
        if (typeof this._scrollView.set_child === 'function')
            this._scrollView.set_child(this._contentBox);
        else
            this._scrollView.add_actor(this._contentBox);
        this._rootBox.add_child(this._scrollView);

        // Footer ("Show all in Files")
        this._footerBtn = new St.Button({
            style_class: 'gstack-footer-btn',
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        this._footerLabel = new St.Label({
            style_class: 'gstack-footer-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._footerBtn.set_child(this._footerLabel);
        this._footerBtnClickedId = this._footerBtn.connect('clicked', () => {
            openFolderInFiles(this._currentPath);
            this.close();
        });
        this._rootBox.add_child(this._footerBtn);

        // Dismiss entry context popover when clicking inside popup
        this._menuButtonPressId = this._menu.actor.connect('button-press-event', (_actor, event) => {
            if (this._entryPopover) {
                const target = getEventActor(event);
                if (!target || !this._entryPopover.containsActor(target))
                    this._dismissEntryPopover();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Keyboard navigation, Quick Look (Space), Ctrl+F, and type-ahead filter
        this._menuKeyPressId = this._menu.actor.connect('key-press-event', (_actor, event) => {
            return this._handleKeyPress(event);
        });

        this._menuOpenStateId = this._menu.connect('open-state-changed', (_m, isOpen) => {
            if (isOpen) {
                if (!this._notifiedDock) {
                    this._notifiedDock = true;
                    this._stackItem.dock?.dash?.emit('menu-opened');
                }
                this._stackItem.setActiveState(true);
            } else {
                this._handleClosed();
            }
        });

        this._unsubModel = this._model.subscribe(() => {
            if (!this._closed && this._isAtRoot) {
                this._allEntries = this._model.entries;
                this._renderFilteredEntries();
            }
        });
    }

    _showSearchBar(initialChar = '') {
        this._searchBar.show();
        this._searchToggleBtn.add_style_class_name('active');
        if (initialChar) {
            this._searchEntry.set_text(initialChar);
            this._searchEntry.clutter_text.set_cursor_position(-1);
        }
        global.stage.set_key_focus(this._searchEntry.clutter_text);
    }

    _hideSearchBar() {
        const hadFilter = this._filterText.length > 0;
        this._filterText = '';
        this._searchEntry.set_text('');
        this._searchBar.hide();
        this._searchToggleBtn.remove_style_class_name('active');
        if (this._menu?.actor)
            global.stage.set_key_focus(this._menu.actor);
        if (hadFilter)
            this._renderFilteredEntries();
    }

    _isSearchFocused() {
        return this._searchBar.visible &&
            global.stage.get_key_focus() === this._searchEntry.clutter_text;
    }

    _setSelectedIndex(nextIndex) {
        const len = this._renderedItems.length;
        if (len === 0) {
            this._selectedIndex = -1;
            return;
        }

        const clamped = Math.max(0, Math.min(len - 1, nextIndex));
        if (this._selectedIndex >= 0 && this._selectedIndex < len) {
            this._renderedItems[this._selectedIndex].actor.remove_style_class_name('gstack-kbd-selected');
        }
        this._selectedIndex = clamped;
        const target = this._renderedItems[clamped].actor;
        target.add_style_class_name('gstack-kbd-selected');
        ensureActorVisible(this._scrollView, target);
    }

    _activateSelected() {
        if (this._selectedIndex < 0 || this._selectedIndex >= this._renderedItems.length) {
            if (this._renderedItems.length > 0)
                this._activateEntry(this._renderedItems[0].entry);
            return;
        }
        this._activateEntry(this._renderedItems[this._selectedIndex].entry);
    }

    _handleKeyPress(event) {
        const sym = event.get_key_symbol();
        const state = event.get_state();
        const ctrl = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const alt = (state & Clutter.ModifierType.MOD1_MASK) !== 0;

        // Ctrl+F toggles search bar
        if (ctrl && (sym === Clutter.KEY_f || sym === Clutter.KEY_F)) {
            if (this._searchBar.visible && !this._filterText)
                this._hideSearchBar();
            else
                this._showSearchBar('');
            return Clutter.EVENT_STOP;
        }

        // Escape: close entry popover -> clear search -> go up -> let PopupMenu close
        if (sym === Clutter.KEY_Escape) {
            if (this._entryPopover) {
                this._dismissEntryPopover();
                return Clutter.EVENT_STOP;
            }
            if (this._searchBar.visible) {
                this._hideSearchBar();
                return Clutter.EVENT_STOP;
            }
            if (!this._isAtRoot) {
                this._navigateUp();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        // Arrow navigation works even while search bar is focused!
        if (sym === Clutter.KEY_Down) {
            const step = this._mode === 'grid' ? this._currentCols : 1;
            this._setSelectedIndex(this._selectedIndex < 0 ? 0 : this._selectedIndex + step);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Up) {
            const step = this._mode === 'grid' ? this._currentCols : 1;
            this._setSelectedIndex(this._selectedIndex < 0 ? 0 : this._selectedIndex - step);
            return Clutter.EVENT_STOP;
        }
        if (this._mode === 'grid' && !this._isSearchFocused()) {
            if (sym === Clutter.KEY_Right) {
                this._setSelectedIndex(this._selectedIndex < 0 ? 0 : this._selectedIndex + 1);
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Left) {
                this._setSelectedIndex(this._selectedIndex < 0 ? 0 : this._selectedIndex - 1);
                return Clutter.EVENT_STOP;
            }
        }

        // Enter opens focused/selected item
        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
            this._activateSelected();
            return Clutter.EVENT_STOP;
        }

        // Space triggers Quick Look when not typing inside search box
        if (sym === Clutter.KEY_space && !this._isSearchFocused()) {
            const targetItem = this._selectedIndex >= 0 && this._selectedIndex < this._renderedItems.length
                ? this._renderedItems[this._selectedIndex]
                : this._renderedItems.find(it => it.actor.hover);
            if (targetItem && !targetItem.entry.isDir) {
                this._triggerQuickLook(targetItem.entry);
                return Clutter.EVENT_STOP;
            }
        }

        // Backspace navigates up a subfolder when not typing inside search box
        if (sym === Clutter.KEY_BackSpace && !this._isSearchFocused() && !this._isAtRoot) {
            this._navigateUp();
            return Clutter.EVENT_STOP;
        }

        // Type-ahead: typing any printable character reveals and feeds the search bar
        if (!ctrl && !alt && !this._isSearchFocused()) {
            const uni = event.get_key_unicode?.();
            if (uni && uni.length === 1 && uni.charCodeAt(0) >= 33) {
                this._showSearchBar(uni);
                return Clutter.EVENT_STOP;
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    open() {
        if (!this._notifiedDock) {
            this._notifiedDock = true;
            this._stackItem.dock?.dash?.emit('menu-opened');
            this._stackItem.dock?.showDock?.();
        }
        this._stackItem.setActiveState(true);
        this._loadCurrentPath();
        this._menu.open(BoxPointer.PopupAnimation.FULL);
    }

    close(animate = true) {
        if (this._closed) {
            if (!animate)
                this.destroy();
            return;
        }
        if (!animate) {
            this.destroy();
            return;
        }
        this._dismissEntryPopover();
        if (this._menu?.isOpen) {
            this._menu.close(BoxPointer.PopupAnimation.FULL);
        } else {
            this._handleClosed(false);
        }
    }

    _disconnectSignals() {
        if (this._backBtn && this._backBtnClickedId) {
            this._backBtn.disconnect(this._backBtnClickedId);
            this._backBtnClickedId = 0;
        }
        if (this._searchToggleBtn && this._searchToggleClickedId) {
            this._searchToggleBtn.disconnect(this._searchToggleClickedId);
            this._searchToggleClickedId = 0;
        }
        if (this._searchEntry && this._searchTextChangedId) {
            this._searchEntry.clutter_text.disconnect(this._searchTextChangedId);
            this._searchTextChangedId = 0;
        }
        if (this._searchEntry && this._searchActivateId) {
            this._searchEntry.clutter_text.disconnect(this._searchActivateId);
            this._searchActivateId = 0;
        }
        if (this._footerBtn && this._footerBtnClickedId) {
            this._footerBtn.disconnect(this._footerBtnClickedId);
            this._footerBtnClickedId = 0;
        }
        if (this._menu?.actor && this._menuButtonPressId) {
            this._menu.actor.disconnect(this._menuButtonPressId);
            this._menuButtonPressId = 0;
        }
        if (this._menu?.actor && this._menuKeyPressId) {
            this._menu.actor.disconnect(this._menuKeyPressId);
            this._menuKeyPressId = 0;
        }
        if (this._menu && this._menuOpenStateId) {
            this._menu.disconnect(this._menuOpenStateId);
            this._menuOpenStateId = 0;
        }
    }

    _handleClosed(immediate = false) {
        if (this._closed)
            return;
        this._closed = true;

        this._disconnectSignals();
        this._dismissEntryPopover();
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._unsubModel) {
            this._unsubModel();
            this._unsubModel = null;
        }

        this._stackItem.setActiveState(false);

        if (this._notifiedDock) {
            this._notifiedDock = false;
            this._stackItem.dock?.dash?.emit('menu-closed');
        }

        this._onClosed?.(this);

        if (this._menu) {
            if (immediate) {
                this._destroyWidgets();
            } else {
                this._onPendingDestroy?.(this);
                this._destroyIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._destroyIdleId = 0;
                    this._destroyWidgets();
                    return GLib.SOURCE_REMOVE;
                });
            }
        } else {
            this._destroyWidgets();
        }
    }

    _destroyWidgets() {
        this._disconnectSignals();
        this._onPendingDestroyDone?.(this);

        if (this._menuManager && this._menu) {
            try {
                this._menuManager.removeMenu(this._menu);
            } catch (_e) {
                // Ignore
            }
        }
        this._menuManager = null;

        if (this._backBtn) {
            try {
                this._backBtn.destroy();
            } catch (_e) {
                // Ignore
            }
            this._backBtn = null;
        }
        if (this._titleLabel) {
            try {
                this._titleLabel.destroy();
            } catch (_e) {
                // Ignore
            }
            this._titleLabel = null;
        }
        if (this._searchToggleBtn) {
            try {
                this._searchToggleBtn.destroy();
            } catch (_e) {
                // Ignore
            }
            this._searchToggleBtn = null;
        }
        if (this._header) {
            try {
                this._header.destroy();
            } catch (_e) {
                // Ignore
            }
            this._header = null;
        }
        if (this._searchEntry) {
            try {
                this._searchEntry.destroy();
            } catch (_e) {
                // Ignore
            }
            this._searchEntry = null;
        }
        if (this._searchBar) {
            try {
                this._searchBar.destroy();
            } catch (_e) {
                // Ignore
            }
            this._searchBar = null;
        }
        if (this._contentBox) {
            try {
                this._contentBox.destroy();
            } catch (_e) {
                // Ignore
            }
            this._contentBox = null;
        }
        if (this._scrollView) {
            try {
                this._scrollView.destroy();
            } catch (_e) {
                // Ignore
            }
            this._scrollView = null;
        }
        if (this._footerLabel) {
            try {
                this._footerLabel.destroy();
            } catch (_e) {
                // Ignore
            }
            this._footerLabel = null;
        }
        if (this._footerBtn) {
            try {
                this._footerBtn.destroy();
            } catch (_e) {
                // Ignore
            }
            this._footerBtn = null;
        }
        if (this._rootBox) {
            try {
                this._rootBox.destroy();
            } catch (_e) {
                // Ignore
            }
            this._rootBox = null;
        }
        if (this._menu) {
            try {
                this._menu.destroy();
            } catch (_e) {
                // Ignore
            }
            this._menu = null;
        }

        this._renderedItems = [];
        this._allEntries = [];
    }

    destroy() {
        if (this._destroyIdleId) {
            GLib.Source.remove(this._destroyIdleId);
            this._destroyIdleId = 0;
        }
        if (!this._closed) {
            this._dismissEntryPopover();
            if (this._menu?.isOpen) {
                this._disconnectSignals();
                try {
                    this._menu.close(BoxPointer.PopupAnimation.NONE);
                } catch (_e) {
                    // Ignore
                }
            }
            this._handleClosed(true);
        } else {
            this._destroyWidgets();
        }
    }

    _dismissEntryPopover() {
        if (this._entryPopover) {
            this._entryPopover.destroy();
            this._entryPopover = null;
        }
    }

    _navigateInto(entry) {
        if (!entry?.isDir || !entry.path)
            return;
        this._dismissEntryPopover();
        this._hideSearchBar();
        this._pathStack.push(entry.path);
        this._loadCurrentPath();
    }

    _navigateUp() {
        if (this._isAtRoot)
            return;
        this._dismissEntryPopover();
        this._hideSearchBar();
        this._pathStack.pop();
        this._loadCurrentPath();
    }

    async _loadCurrentPath() {
        if (this._closed)
            return;

        this._updateHeader();

        if (this._isAtRoot && this._model.loaded) {
            this._allEntries = this._model.entries;
            this._renderFilteredEntries();
            return;
        }

        if (this._cancellable)
            this._cancellable.cancel();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        this._contentBox.destroy_all_children();
        this._renderedItems = [];
        this._selectedIndex = -1;
        this._contentBox.add_child(new St.Label({
            text: _('Loading…'),
            style_class: 'gstack-empty-label',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        try {
            const cfg = this._model.config;
            const entries = await listDirectoryAsync(this._currentPath, {
                sortBy: cfg.sortBy,
                sortDescending: cfg.sortDescending,
                showHidden: cfg.showHidden,
            }, cancellable);

            if (this._closed || cancellable.is_cancelled())
                return;

            this._allEntries = entries;
            this._renderFilteredEntries();
        } catch (e) {
            if (this._closed || cancellable.is_cancelled())
                return;
            this._contentBox.destroy_all_children();
            this._contentBox.add_child(new St.Label({
                text: _('Unable to open folder: %s').format(e.message || e),
                style_class: 'gstack-empty-label',
                x_align: Clutter.ActorAlign.CENTER,
            }));
        }
    }

    _updateHeader() {
        this._backBtn.visible = !this._isAtRoot;
        if (this._isAtRoot) {
            this._titleLabel.set_text(getStackLabel(this._model.config));
        } else {
            const base = Gio.File.new_for_path(this._currentPath).get_basename() || this._currentPath;
            this._titleLabel.set_text(base);
        }
    }

    _renderFilteredEntries() {
        const query = this._filterText.toLowerCase();
        const filtered = query
            ? this._allEntries.filter(e => e.displayName.toLowerCase().includes(query))
            : this._allEntries;
        this._renderEntries(filtered, query.length > 0);
    }

    _renderEntries(entries, isFiltered = false) {
        if (this._closed)
            return;

        if (this._cancellable)
            this._cancellable.cancel();
        this._cancellable = new Gio.Cancellable();
        const cancellable = this._cancellable;

        this._contentBox.destroy_all_children();
        this._renderedItems = [];
        this._selectedIndex = -1;
        this._updateHeader();

        const cfg = this._model.config;
        const maxItems = cfg.maxItems || 40;
        const total = entries.length;
        const visible = entries.slice(0, maxItems);
        const showThumbs = this._settings.get_boolean('show-thumbnails');

        if (total === 0) {
            this._contentBox.add_child(new St.Label({
                text: isFiltered ? _('No matches for "%s"').format(this._filterText) : _('Folder is empty'),
                style_class: 'gstack-empty-label',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            this._footerLabel.set_text(_('Open in Files'));
            return;
        }

        if (this._mode === 'list')
            this._renderList(visible, showThumbs, cancellable);
        else
            this._renderGrid(visible, showThumbs, cancellable);

        if (isFiltered) {
            this._setSelectedIndex(0);
            this._footerLabel.set_text(
                total === 1
                    ? _('1 match — Open in Files')
                    : _('%d matches — Open in Files').format(total)
            );
        } else if (total > visible.length) {
            const extra = total - visible.length;
            this._footerLabel.set_text(_('Show %d more in Files (%d total)').format(extra, total));
        } else {
            this._footerLabel.set_text(_('Open in Files (%d)').format(total));
        }

        if (this._pendingSelectedUri) {
            const idx = this._renderedItems.findIndex(it => it.entry?.uri === this._pendingSelectedUri);
            this._pendingSelectedUri = null;
            if (idx >= 0)
                this._setSelectedIndex(idx);
        }
    }

    _attachItemDrag(actor, entry, showThumbs) {
        attachDragOut(actor, {
            entry,
            thumbnailCache: this._thumbnailCache,
            showThumbnails: showThumbs,
            getStackItems: this._getStackItems,
            onDragStart: () => {
                if (this._menu?.actor)
                    this._menu.actor.opacity = 0;
            },
            onDragFinish: () => this.close(false),
            onTransferDone: () => this._model.refresh(),
        });
    }

    _renderGrid(entries, showThumbs, cancellable) {
        const iconSize = this._settings.get_int('grid-icon-size');
        const configuredCols = this._settings.get_int('grid-columns');
        const tileWidth = Math.max(92, iconSize + 36);
        const maxColsForScreen = Math.max(2, Math.floor((this._maxPopupWidth - 40) / (tileWidth + 8)));
        const cols = Math.min(configuredCols, maxColsForScreen, Math.max(2, entries.length));
        this._currentCols = cols;

        const gridWidget = new St.Widget({
            style_class: 'gstack-grid',
            layout_manager: new Clutter.GridLayout({
                column_spacing: 6,
                row_spacing: 8,
                column_homogeneous: true,
            }),
        });
        const layout = gridWidget.layout_manager;

        entries.forEach((entry, index) => {
            const tile = new St.Button({
                style_class: 'gstack-grid-tile',
                reactive: true,
                can_focus: true,
                track_hover: true,
                button_mask: PRIMARY_SECONDARY_BUTTON_MASK,
                width: tileWidth,
            });

            const tileBox = createVerticalBox({
                style_class: 'gstack-grid-tile-box',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.START,
            });

            const preview = this._thumbnailCache.createPreviewWidget(
                entry,
                iconSize,
                showThumbs,
                cancellable
            );
            tileBox.add_child(preview);

            const label = new St.Label({
                text: entry.displayName,
                style_class: 'gstack-grid-label',
                x_align: Clutter.ActorAlign.CENTER,
            });
            label.clutter_text.line_wrap = true;
            label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            label.set_style(`max-width: ${tileWidth - 12}px;`);
            tileBox.add_child(label);

            tile.set_child(tileBox);

            tile.connect('clicked', (_btn, mouseBtn) => {
                if (mouseBtn === Clutter.BUTTON_SECONDARY) {
                    this._openEntryPopover(entry, tile);
                    return;
                }
                this._activateEntry(entry);
            });

            this._attachItemDrag(tile, entry, showThumbs);
            this._renderedItems.push({ actor: tile, entry });

            const col = index % cols;
            const row = Math.floor(index / cols);
            layout.attach(tile, col, row, 1, 1);
        });

        this._contentBox.add_child(gridWidget);
    }

    _renderList(entries, showThumbs, cancellable) {
        this._currentCols = 1;
        const listBox = createVerticalBox({
            style_class: 'gstack-list',
            x_expand: true,
        });

        for (const entry of entries) {
            const rowBtn = new St.Button({
                style_class: 'gstack-list-row',
                reactive: true,
                can_focus: true,
                track_hover: true,
                button_mask: PRIMARY_SECONDARY_BUTTON_MASK,
                x_expand: true,
            });

            const rowBox = new St.BoxLayout({
                style_class: 'gstack-list-row-box',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const preview = this._thumbnailCache.createPreviewWidget(
                entry,
                LIST_ICON_SIZE,
                showThumbs,
                cancellable
            );
            rowBox.add_child(preview);

            const nameLabel = new St.Label({
                text: entry.displayName,
                style_class: 'gstack-list-name',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            rowBox.add_child(nameLabel);

            const dateStr = formatShortDate(entry.mtime);
            if (dateStr) {
                rowBox.add_child(new St.Label({
                    text: dateStr,
                    style_class: 'gstack-list-meta',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            if (entry.isDir) {
                rowBox.add_child(new St.Icon({
                    icon_name: 'go-next-symbolic',
                    icon_size: 14,
                    style_class: 'gstack-list-chevron',
                }));
            }

            rowBtn.set_child(rowBox);

            rowBtn.connect('clicked', (_btn, mouseBtn) => {
                if (mouseBtn === Clutter.BUTTON_SECONDARY) {
                    this._openEntryPopover(entry, rowBtn);
                    return;
                }
                this._activateEntry(entry);
            });

            this._attachItemDrag(rowBtn, entry, showThumbs);
            this._renderedItems.push({ actor: rowBtn, entry });
            listBox.add_child(rowBtn);
        }

        this._contentBox.add_child(listBox);
    }

    _activateEntry(entry) {
        this._dismissEntryPopover();
        if (entry.isDir) {
            this._navigateInto(entry);
            return;
        }
        launchEntry(entry);
        if (this._settings.get_boolean('close-on-open'))
            this.close();
    }

    _triggerQuickLook(entry) {
        if (this._onQuickLook) {
            this._onQuickLook(entry, {
                stackItem: this._stackItem,
                mode: this._mode,
                pathStack: [...this._pathStack],
                entries: this._renderedItems.map(it => it.entry),
            });
            return;
        }
        quickLookEntry(entry, this._thumbnailCache, this._stackItem.monitorIndex, {
            onSushiOpened: () => this.close(true),
        });
    }

    _openEntryPopover(entry, sourceActor) {
        this._dismissEntryPopover();
        const [x, y] = sourceActor.get_transformed_position();
        const [w, h] = sourceActor.get_transformed_size();
        const monitor = Main.layoutManager.monitors[this._stackItem.monitorIndex] ||
            Main.layoutManager.primaryMonitor;

        this._entryPopover = new EntryActionPopover({
            parentGroup: Main.uiGroup,
            entry,
            x: x + Math.round(w * 0.5),
            y: y + Math.round(h * 0.5),
            monitor,
            thumbnailCache: this._thumbnailCache,
            monitorIndex: this._stackItem.monitorIndex,
            onActionDone: shouldClose => {
                if (shouldClose && this._settings.get_boolean('close-on-open'))
                    this.close();
            },
            onQuickLook: targetEntry => {
                this._triggerQuickLook(targetEntry);
            },
            onTrashed: () => {
                if (!this._closed) {
                    if (this._isAtRoot)
                        this._model.refresh();
                    else
                        this._loadCurrentPath();
                }
            },
        });
    }
}

/**
 * Authentic macOS curved Fan view!
 * Fans floating icon/thumbnail cards with dark pill labels directly out of the dock icon
 * along a subtle quadratic curve with GPU-composited animations, keyboard nav,
 * Spacebar Quick Look, and drag-out to Desktop / Stack / Trash.
 */
class FanStackPopup {
    constructor({
        stackItem,
        settings,
        thumbnailCache,
        getStackItems,
        initialSelectedUri = null,
        onClosed,
        onOpenGrid,
        onQuickLook = null,
    }) {
        this._stackItem = stackItem;
        this._model = stackItem.model;
        this._settings = settings;
        this._thumbnailCache = thumbnailCache;
        this._getStackItems = getStackItems;
        this._onClosed = onClosed;
        this._onOpenGrid = onOpenGrid;
        this._onQuickLook = onQuickLook;
        this._pendingSelectedUri = initialSelectedUri;

        this._closed = false;
        this._closing = false;
        this._animStarted = false;
        this._animStageSignalId = 0;
        this._animIdleId = 0;
        this._animFallbackTimerId = 0;
        this._notifiedDock = false;
        this._grab = null;
        this._backdrop = null;
        this._dismissLayer = null;
        this._entryPopover = null;
        this._fanActors = [];
        this._selectedIndex = -1;
        this._cancellable = new Gio.Cancellable();
    }

    open() {
        const anchor = this._stackItem.anchorActor;
        if (!anchor || !anchor.mapped) {
            this._onClosed?.(this);
            return;
        }

        const monitorIndex = this._stackItem.monitorIndex;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitorIndex);
        const side = this._stackItem.dockPosition;
        const [anchorX, anchorY] = anchor.get_transformed_position();
        const [anchorW, anchorH] = anchor.get_transformed_size();

        const originX = Math.round(anchorX + anchorW / 2);
        const originY = Math.round(anchorY + anchorH / 2);
        this._originX = originX;
        this._originY = originY;

        // Lock Dash to Dock visibility BEFORE adding the backdrop / taking modal grab,
        // otherwise losing hover on dock._box queues hideDock() before _ignoreHover is set.
        this._notifiedDock = true;
        this._stackItem.dock?.dash?.emit('menu-opened');
        this._stackItem.dock?.showDock?.();
        this._stackItem.setActiveState(true);

        // Full-stage container using FixedLayout; a separate reactive dismiss layer
        // sits behind all fan items so outside clicks reliably close the fan.
        this._backdrop = new St.Widget({
            name: 'gstacksFanBackdrop',
            layout_manager: new Clutter.FixedLayout(),
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });

        this._dismissLayer = new St.Widget({
            name: 'gstacksFanDismissLayer',
            reactive: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });

        this._dismissLayer.connect('button-press-event', () => {
            if (this._entryPopover) {
                this._dismissEntryPopover();
                return Clutter.EVENT_STOP;
            }
            this.close(true);
            return Clutter.EVENT_STOP;
        });

        this._backdrop.add_child(this._dismissLayer);

        this._backdrop.connect('key-press-event', (_actor, event) => {
            return this._handleKeyPress(event);
        });

        Main.uiGroup.add_child(this._backdrop);

        try {
            this._grab = Main.pushModal(this._backdrop, {
                actionMode: Shell.ActionMode.POPUP,
            });
            global.stage.set_key_focus(this._backdrop);
        } catch (e) {
            console.warn('[GStacks] Fan pushModal failed:', e.message);
            this._grab = null;
        }

        this._populateFan(workArea, side, anchorX, anchorY, anchorW, anchorH);
    }

    _setSelectedIndex(nextIndex) {
        const len = this._fanActors.length;
        if (len === 0) {
            this._selectedIndex = -1;
            return;
        }

        const wrapped = ((nextIndex % len) + len) % len;
        if (this._selectedIndex >= 0 && this._selectedIndex < len)
            this._fanActors[this._selectedIndex].setSelected(false);

        this._selectedIndex = wrapped;
        this._fanActors[wrapped].setSelected(true);
    }

    _handleKeyPress(event) {
        const sym = event.get_key_symbol();

        if (sym === Clutter.KEY_Escape) {
            if (this._entryPopover)
                this._dismissEntryPopover();
            else
                this.close(true);
            return Clutter.EVENT_STOP;
        }

        // Index 0 is bottommost (closest to dock), index N-1 is topmost
        const isTopDock = this._stackItem.dockPosition === St.Side.TOP;
        if (sym === Clutter.KEY_Up) {
            const delta = isTopDock ? -1 : 1;
            this._setSelectedIndex(this._selectedIndex < 0 ? 0 : this._selectedIndex + delta);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Down) {
            const delta = isTopDock ? 1 : -1;
            this._setSelectedIndex(this._selectedIndex < 0 ? this._fanActors.length - 1 : this._selectedIndex + delta);
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
            const target = this._selectedIndex >= 0
                ? this._fanActors[this._selectedIndex]
                : this._fanActors[0];
            if (target)
                target.activate();
            return Clutter.EVENT_STOP;
        }

        if (sym === Clutter.KEY_space) {
            const target = this._selectedIndex >= 0
                ? this._fanActors[this._selectedIndex]
                : this._fanActors.find(a => a.itemBtn.hover);
            if (target?.entry && !target.entry.isDir) {
                this._triggerQuickLook(target.entry);
                return Clutter.EVENT_STOP;
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _populateFan(workArea, side, anchorX, anchorY, anchorW, anchorH) {
        const cfg = this._model.config;
        const entries = this._model.entries;
        const showThumbs = this._settings.get_boolean('show-thumbnails');
        const fanCurve = this._settings.get_int('fan-curve');
        const fanMax = cfg.fanMaxItems || 8;

        const visibleEntries = entries.slice(0, fanMax);
        const remaining = Math.max(0, entries.length - visibleEntries.length);

        // Decide which horizontal side labels sit on so they stay comfortably inside the monitor
        const isOnRightHalf = (anchorX + anchorW / 2) > (workArea.x + workArea.width * 0.5);
        const labelOnLeft = side === St.Side.RIGHT || (side !== St.Side.LEFT && isOnRightHalf);
        const curveSign = labelOnLeft ? -1 : 1;

        const items = visibleEntries.map(entry => ({
            type: 'entry',
            entry,
            label: entry.displayName,
        }));

        // Always provide a top "more / Open in Files" card like macOS Stacks
        if (entries.length === 0) {
            items.push({
                type: 'more',
                label: _('Empty — Open in Files'),
            });
        } else if (remaining > 0) {
            items.push({
                type: 'more',
                label: _('%d more in Files…').format(remaining),
                hasGridSwitch: true,
            });
        } else {
            items.push({
                type: 'more',
                label: _('Open "%s" in Files').format(getStackLabel(cfg)),
                hasGridSwitch: true,
            });
        }

        const count = items.length;
        const isVerticalFan = (side === St.Side.BOTTOM || side === St.Side.TOP);

        // Compute spacing that fits cleanly within monitor workArea
        let step = FAN_STEP_Y;
        if (isVerticalFan) {
            const availH = side === St.Side.BOTTOM
                ? Math.max(180, anchorY - workArea.y - 24)
                : Math.max(180, (workArea.y + workArea.height) - (anchorY + anchorH) - 24);
            step = Math.min(FAN_STEP_Y, Math.max(44, Math.floor(availH / count)));
        } else {
            const availH = Math.max(220, workArea.height - 40);
            step = Math.min(FAN_STEP_Y, Math.max(44, Math.floor(availH / count)));
        }

        const iconSize = Math.min(FAN_ICON_SIZE, Math.max(36, step - 10));

        for (let i = 0; i < count; i++) {
            const item = items[i];
            const t = count > 1 ? i / (count - 1) : 0;

            const row = new St.BoxLayout({
                style_class: 'gstack-fan-row',
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.set_pivot_point(0.5, 0.5);

            // Clickable main fan item button (icon card + pill label)
            const itemBtn = new St.Button({
                style_class: 'gstack-fan-item',
                reactive: true,
                can_focus: true,
                track_hover: true,
                button_mask: PRIMARY_SECONDARY_BUTTON_MASK,
            });

            const itemContent = new St.BoxLayout({
                style_class: 'gstack-fan-item-content',
                y_align: Clutter.ActorAlign.CENTER,
            });

            // Icon card (Cairo-rendered rotated frame for crisp anti-aliased edges)
            const baseCardStyle = item.type === 'more' ? FAN_CARD_STYLE_MORE : FAN_CARD_STYLE;
            const smoothCard = createSmoothCard({
                size: iconSize + 10,
                angle: 0,
                maxAngle: 8,
                radius: 10,
                style: baseCardStyle,
                maxShadowBlur: FAN_CARD_STYLE_ACTIVE.shadowBlur,
                maxShadowOffsetY: FAN_CARD_STYLE_ACTIVE.shadowOffsetY,
                styleClass: item.type === 'more'
                    ? 'gstack-fan-card gstack-fan-card-more'
                    : 'gstack-fan-card',
            });
            const iconCard = smoothCard.actor;

            let isKbdSelected = false;
            const syncCardHighlight = () => {
                const highlighted = isKbdSelected || itemBtn.hover || itemBtn.has_key_focus();
                smoothCard.setStyle(highlighted ? FAN_CARD_STYLE_ACTIVE : baseCardStyle);
            };
            itemBtn.connect('notify::hover', syncCardHighlight);
            itemBtn.connect('key-focus-in', syncCardHighlight);
            itemBtn.connect('key-focus-out', syncCardHighlight);

            if (item.type === 'more') {
                smoothCard.setChild(new St.Icon({
                    icon_name: 'folder-open-symbolic',
                    icon_size: Math.round(iconSize * 0.58),
                    style_class: 'gstack-fan-more-icon',
                }));
            } else {
                const preview = this._thumbnailCache.createPreviewWidget(
                    item.entry,
                    iconSize,
                    showThumbs,
                    this._cancellable
                );
                smoothCard.setChild(preview);
            }

            // Floating macOS-style dark pill label
            const pillBox = new St.BoxLayout({
                style_class: item.type === 'more'
                    ? 'gstack-fan-pill gstack-fan-pill-more'
                    : 'gstack-fan-pill',
                y_align: Clutter.ActorAlign.CENTER,
            });

            const pillLabel = new St.Label({
                text: item.label,
                style_class: 'gstack-fan-label',
                y_align: Clutter.ActorAlign.CENTER,
            });
            pillLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            pillBox.add_child(pillLabel);

            if (item.type === 'entry' && item.entry.isDir) {
                pillBox.add_child(new St.Icon({
                    icon_name: 'go-next-symbolic',
                    icon_size: 13,
                    style_class: 'gstack-fan-folder-arrow',
                }));
            }

            // Order icon and pill according to label side
            if (labelOnLeft) {
                itemContent.add_child(pillBox);
                itemContent.add_child(iconCard);
            } else {
                itemContent.add_child(iconCard);
                itemContent.add_child(pillBox);
            }

            itemBtn.set_child(itemContent);

            const activate = () => {
                this._dismissEntryPopover();
                if (item.type === 'more') {
                    openFolderInFiles(cfg.path);
                    this.close(true);
                    return;
                }
                if (item.entry.isDir) {
                    const targetPath = item.entry.path;
                    this.close(false);
                    this._onOpenGrid?.(targetPath);
                } else {
                    launchEntry(item.entry);
                    if (this._settings.get_boolean('close-on-open'))
                        this.close(true);
                }
            };

            itemBtn.connect('clicked', (_btn, mouseBtn) => {
                if (mouseBtn === Clutter.BUTTON_SECONDARY && item.type === 'entry') {
                    this._openEntryPopover(item.entry, itemBtn);
                    return;
                }
                activate();
            });

            if (item.type === 'entry') {
                attachDragOut(itemBtn, {
                    entry: item.entry,
                    thumbnailCache: this._thumbnailCache,
                    showThumbnails: showThumbs,
                    getStackItems: this._getStackItems,
                    onDragStart: () => {
                        if (this._backdrop)
                            this._backdrop.opacity = 0;
                    },
                    onDragFinish: () => this.close(false),
                    onTransferDone: () => this._model.refresh(),
                });
            }

            // Optional separate Grid-switch button sits as a clean sibling on the "more" row
            let gridSwitchBtn = null;
            if (item.hasGridSwitch) {
                gridSwitchBtn = new St.Button({
                    style_class: 'gstack-fan-grid-btn',
                    reactive: true,
                    can_focus: true,
                    accessible_name: _('Switch to Grid view'),
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({ icon_name: 'view-grid-symbolic', icon_size: 15 }),
                });
                gridSwitchBtn.connect('clicked', () => {
                    this.close(false);
                    this._onOpenGrid?.(null);
                });
            }

            if (gridSwitchBtn && labelOnLeft) {
                row.add_child(gridSwitchBtn);
                row.add_child(itemBtn);
            } else if (gridSwitchBtn) {
                row.add_child(itemBtn);
                row.add_child(gridSwitchBtn);
            } else {
                row.add_child(itemBtn);
            }

            this._backdrop.add_child(row);
            row.ensure_style();

            const [, natW] = row.get_preferred_width(-1);
            const [, natH] = row.get_preferred_height(-1);
            const cardHalf = (iconSize + 10) / 2;

            // Compute icon center along the macOS curve
            let iconCenterX;
            let iconCenterY;
            let tiltAngle = 0;

            if (side === St.Side.BOTTOM) {
                iconCenterX = this._originX + curveSign * fanCurve * (t * t);
                iconCenterY = anchorY - 14 - cardHalf - i * step;
                tiltAngle = curveSign * (t * 7);
            } else if (side === St.Side.TOP) {
                iconCenterX = this._originX + curveSign * fanCurve * (t * t);
                iconCenterY = anchorY + anchorH + 14 + cardHalf + i * step;
                tiltAngle = -curveSign * (t * 7);
            } else if (side === St.Side.LEFT) {
                const startY = Math.min(
                    workArea.y + workArea.height - cardHalf - 16,
                    Math.max(workArea.y + cardHalf + 16 + (count - 1) * step, this._originY + Math.round(((count - 1) * step) / 2))
                );
                iconCenterX = anchorX + anchorW + 18 + cardHalf + Math.round(fanCurve * 0.8 * (t * t));
                iconCenterY = startY - i * step;
                tiltAngle = (t - 0.5) * 6;
            } else {
                // RIGHT dock
                const startY = Math.min(
                    workArea.y + workArea.height - cardHalf - 16,
                    Math.max(workArea.y + cardHalf + 16 + (count - 1) * step, this._originY + Math.round(((count - 1) * step) / 2))
                );
                iconCenterX = anchorX - 18 - cardHalf - Math.round(fanCurve * 0.8 * (t * t));
                iconCenterY = startY - i * step;
                tiltAngle = -(t - 0.5) * 6;
            }

            // Convert icon center -> row top-left depending on whether pill is on left or right
            let targetX = labelOnLeft
                ? Math.round(iconCenterX + cardHalf - natW)
                : Math.round(iconCenterX - cardHalf);
            let targetY = Math.round(iconCenterY - natH / 2);

            // Clamp safely inside monitor work area
            targetX = Math.max(workArea.x + 8, Math.min(targetX, workArea.x + workArea.width - natW - 8));
            targetY = Math.max(workArea.y + 8, Math.min(targetY, workArea.y + workArea.height - natH - 8));

            const startDx = Math.round((this._originX - natW / 2) - targetX);
            const startDy = Math.round((this._originY - natH / 2) - targetY);

            // Tilt icon card (card frame is vector-rotated in Cairo; label text stays horizontal!)
            smoothCard.setAngle(tiltAngle);

            // Place at final layout position once and animate purely with GPU translation/scale.
            // Start at opacity 1 (1/255, invisible behind the dock icon) so Clutter paints and
            // caches all St borders & box-shadow textures on Frame 1 before the ease timeline
            // starts cleanly at t = 0 on Frame 2.
            row.set_position(targetX, targetY);
            row.translation_x = startDx;
            row.translation_y = startDy;
            row.opacity = 1;
            row.scale_x = 0.55;
            row.scale_y = 0.55;

            this._fanActors.push({
                row,
                itemBtn,
                entry: item.type === 'entry' ? item.entry : null,
                activate,
                setSelected: selected => {
                    isKbdSelected = selected;
                    if (selected)
                        itemBtn.add_style_class_name('gstack-kbd-selected');
                    else
                        itemBtn.remove_style_class_name('gstack-kbd-selected');
                    syncCardHighlight();
                },
                startDx,
                startDy,
            });
        }

        if (this._pendingSelectedUri) {
            const idx = this._fanActors.findIndex(a => a.entry?.uri === this._pendingSelectedUri);
            this._pendingSelectedUri = null;
            if (idx >= 0)
                this._setSelectedIndex(idx);
        }

        this._scheduleOpenAnimation();
    }

    _clearAnimPending() {
        if (this._animStageSignalId) {
            try {
                global.stage.disconnect(this._animStageSignalId);
            } catch (_e) {
                // Ignore
            }
            this._animStageSignalId = 0;
        }
        if (this._animIdleId) {
            GLib.Source.remove(this._animIdleId);
            this._animIdleId = 0;
        }
        if (this._animFallbackTimerId) {
            GLib.Source.remove(this._animFallbackTimerId);
            this._animFallbackTimerId = 0;
        }
    }

    _scheduleOpenAnimation() {
        this._clearAnimPending();

        const kick = () => {
            this._clearAnimPending();
            if (this._closed || this._closing || this._animStarted)
                return;
            this._startOpenAnimation();
        };

        try {
            this._animStageSignalId = global.stage.connect('after-paint', (_stage, view) => {
                if (!stageViewContainsPoint(view, this._originX, this._originY))
                    return;
                if (this._animStageSignalId) {
                    global.stage.disconnect(this._animStageSignalId);
                    this._animStageSignalId = 0;
                }
                if (!this._animIdleId) {
                    this._animIdleId = GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
                        this._animIdleId = 0;
                        kick();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
        } catch (_e) {
            this._animStageSignalId = 0;
        }

        this._animFallbackTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._animFallbackTimerId = 0;
            kick();
            return GLib.SOURCE_REMOVE;
        });
    }

    _startOpenAnimation() {
        if (this._closed || this._closing || this._animStarted)
            return;
        this._animStarted = true;

        this._fanActors.forEach(({ row }, i) => {
            row.ease({
                translation_x: 0,
                translation_y: 0,
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                duration: 190 + i * 14,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
    }

    _triggerQuickLook(entry) {
        if (this._onQuickLook) {
            this._onQuickLook(entry, {
                stackItem: this._stackItem,
                mode: 'fan',
                pathStack: null,
                entries: this._fanActors.map(a => a.entry),
            });
            return;
        }
        quickLookEntry(entry, this._thumbnailCache, this._stackItem.monitorIndex, {
            onSushiOpened: () => this.close(true),
        });
    }

    _openEntryPopover(entry, sourceActor) {
        this._dismissEntryPopover();
        const [x, y] = sourceActor.get_transformed_position();
        const [w, h] = sourceActor.get_transformed_size();
        const monitor = Main.layoutManager.monitors[this._stackItem.monitorIndex] ||
            Main.layoutManager.primaryMonitor;

        this._entryPopover = new EntryActionPopover({
            parentGroup: this._backdrop,
            entry,
            x: x + Math.round(w * 0.5),
            y: y + Math.round(h * 0.5),
            monitor,
            thumbnailCache: this._thumbnailCache,
            monitorIndex: this._stackItem.monitorIndex,
            onActionDone: shouldClose => {
                if (shouldClose && this._settings.get_boolean('close-on-open'))
                    this.close(true);
            },
            onQuickLook: targetEntry => {
                this._triggerQuickLook(targetEntry);
            },
            onTrashed: () => {
                this._model.refresh();
                this.close(true);
            },
        });
    }

    _dismissEntryPopover() {
        if (this._entryPopover) {
            this._entryPopover.destroy();
            this._entryPopover = null;
        }
    }

    close(animate = true) {
        if (this._closed)
            return;
        if (!animate) {
            this._cleanup();
            return;
        }
        if (this._closing)
            return;
        this._closing = true;
        this._clearAnimPending();
        this._dismissEntryPopover();

        if (!this._animStarted || this._fanActors.length === 0) {
            this._cleanup();
            return;
        }

        // Release modal grab immediately so desktop is responsive during collapse animation
        this._releaseModal();

        let pending = this._fanActors.length;
        for (const { row, startDx, startDy } of this._fanActors) {
            row.remove_all_transitions();
            row.ease({
                translation_x: startDx,
                translation_y: startDy,
                opacity: 0,
                scale_x: 0.5,
                scale_y: 0.5,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    pending--;
                    if (pending <= 0)
                        this._cleanup();
                },
            });
        }
    }

    _releaseModal() {
        if (this._grab) {
            try {
                Main.popModal(this._grab);
            } catch (_e) {
                // Ignore if already popped
            }
            this._grab = null;
        }
    }

    _cleanup() {
        if (this._closed)
            return;
        this._closed = true;
        this._closing = false;

        this._clearAnimPending();
        this._dismissEntryPopover();
        this._releaseModal();

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        for (const { row } of this._fanActors) {
            try {
                row.remove_all_transitions();
            } catch (_e) {
                // Ignore
            }
        }
        if (this._backdrop) {
            this._backdrop.destroy();
            this._backdrop = null;
            this._dismissLayer = null;
        }
        this._fanActors = [];

        this._stackItem.setActiveState(false);

        if (this._notifiedDock) {
            this._notifiedDock = false;
            this._stackItem.dock?.dash?.emit('menu-closed');
        }

        this._onClosed?.(this);
    }

    destroy() {
        this.close(false);
    }
}

/**
 * Coordinates open Stack popups across all docks so at most one popup is open at a time.
 */
export class StackPopupController {
    constructor({ settings, thumbnailCache, getStackItems = null }) {
        initFileActions();
        this._settings = settings;
        this._thumbnailCache = thumbnailCache;
        this._getStackItems = getStackItems;

        this._activePopup = null;
        this._activeItem = null;
        this._pendingDestroyPopups = new Set();
        this._switchIdleId = 0;
        this._reopenTimeoutId = 0;

        this._uiWarmedUp = false;
        this._warmedIconKeys = new Set();
        this._warmupActor = null;
        this._warmupStageSignalId = 0;
        this._warmupDestroyIdleId = 0;
        this._warmupFallbackTimerId = 0;
    }

    _cleanupWarmup() {
        if (this._warmupStageSignalId) {
            try {
                global.stage.disconnect(this._warmupStageSignalId);
            } catch (_e) {
                // Ignore
            }
            this._warmupStageSignalId = 0;
        }
        if (this._warmupDestroyIdleId) {
            GLib.Source.remove(this._warmupDestroyIdleId);
            this._warmupDestroyIdleId = 0;
        }
        if (this._warmupFallbackTimerId) {
            GLib.Source.remove(this._warmupFallbackTimerId);
            this._warmupFallbackTimerId = 0;
        }
        if (this._warmupActor) {
            try {
                this._warmupActor.destroy();
            } catch (_e) {
                // Ignore
            }
            this._warmupActor = null;
        }
    }

    /**
     * Proactively warms thumbnail GPU textures, St.TextureCache icons, CSS shadow
     * pipelines, and Pango glyph atlases for the given FolderModel list so the
     * very first stack open animation runs at full framerate.
     */
    preloadModels(models) {
        if (!Array.isArray(models) || models.length === 0)
            return;

        const showThumbs = this._settings.get_boolean('show-thumbnails');
        const gridIconSize = this._settings.get_int('grid-icon-size');
        const iconsToWarm = [];
        const queuedKeys = new Set();

        for (const model of models) {
            if (!model?.loaded)
                continue;

            const cfg = model.config;
            const entries = model.entries;
            if (!entries || entries.length === 0)
                continue;

            const fanMax = cfg.fanMaxItems || 8;
            const maxItems = cfg.maxItems || 40;
            const effectiveMode = cfg.viewMode === 'auto'
                ? (entries.length <= fanMax ? 'fan' : 'grid')
                : cfg.viewMode;

            const visibleLimit = effectiveMode === 'fan'
                ? fanMax
                : Math.min(maxItems, 24);
            const iconSize = effectiveMode === 'fan'
                ? Math.round(FAN_ICON_SIZE * 0.82)
                : (effectiveMode === 'list'
                    ? Math.round(LIST_ICON_SIZE * 0.82)
                    : Math.round(gridIconSize * 0.82));

            if (showThumbs && this._thumbnailCache) {
                // Always prioritize the top fanMax entries (with background thumbnailer generation)
                this._thumbnailCache.preloadEntries(entries, Math.max(FAN_ICON_SIZE, gridIconSize), {
                    limit: Math.min(fanMax, visibleLimit),
                    concurrency: 2,
                    requestGeneration: true,
                });
                if (visibleLimit > fanMax) {
                    this._thumbnailCache.preloadEntries(
                        entries.slice(fanMax),
                        Math.max(FAN_ICON_SIZE, gridIconSize),
                        {
                            limit: visibleLimit - fanMax,
                            concurrency: 2,
                            requestGeneration: false,
                        }
                    );
                }
            }

            const slice = entries.slice(0, visibleLimit);
            for (const entry of slice) {
                if (!entry?.icon)
                    continue;
                let giconStr = '';
                try {
                    giconStr = entry.icon.to_string?.() || '';
                } catch (_e) {
                    giconStr = '';
                }
                if (!giconStr)
                    continue;
                const key = `${giconStr}@${iconSize}`;
                if (this._warmedIconKeys.has(key) || queuedKeys.has(key))
                    continue;
                queuedKeys.add(key);
                iconsToWarm.push({ key, gicon: entry.icon, size: iconSize });
                if (iconsToWarm.length >= 16)
                    break;
            }
        }

        if (!this._uiWarmedUp || iconsToWarm.length > 0)
            this._runUiWarmup(iconsToWarm);
    }

    preloadForItem(stackItem) {
        if (!stackItem?.model)
            return;
        this.preloadModels([stackItem.model]);
    }

    _runUiWarmup(iconsToWarm) {
        if (this._warmupActor || Main.sessionMode?.isLocked)
            return;

        const monitor = Main.layoutManager.primaryMonitor || Main.layoutManager.monitors?.[0];
        if (!monitor)
            return;

        const needBaseUi = !this._uiWarmedUp;
        if (!needBaseUi && iconsToWarm.length === 0)
            return;

        // Paint one virtually invisible (opacity 1/255) non-reactive probe inside the
        // primary monitor's StageView so Clutter compiles shaders, St shadows, Pango
        // glyph atlases, and St.TextureCache SVG icons before the user ever clicks.
        const root = new St.Widget({
            name: 'gstacksWarmupProbe',
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
            can_focus: false,
            x: monitor.x,
            y: monitor.y,
            opacity: 1,
        });

        if (needBaseUi) {
            this._uiWarmedUp = true;

            const fanRow = new St.BoxLayout({ style_class: 'gstack-fan-row' });
            const fanCard = new St.Bin({
                style_class: 'gstack-fan-card',
                width: FAN_ICON_SIZE + 10,
                height: FAN_ICON_SIZE + 10,
            });
            fanCard.set_child(new St.Widget({
                style_class: 'gstack-thumb-image',
                width: FAN_ICON_SIZE,
                height: FAN_ICON_SIZE,
            }));
            const fanPill = new St.BoxLayout({ style_class: 'gstack-fan-pill' });
            fanPill.add_child(new St.Label({
                text: UI_WARMUP_GLYPH_SAMPLE,
                style_class: 'gstack-fan-label',
            }));
            const fanGridBtn = new St.Button({
                style_class: 'gstack-fan-grid-btn',
                reactive: false,
                child: new St.Icon({ icon_name: 'view-grid-symbolic', icon_size: 15 }),
            });
            fanRow.add_child(fanCard);
            fanRow.add_child(fanPill);
            fanRow.add_child(fanGridBtn);
            root.add_child(fanRow);

            const boxedProbe = createVerticalBox({
                style_class: 'popup-menu-content gstack-boxed-root',
            });
            boxedProbe.add_child(new St.Label({
                text: UI_WARMUP_GLYPH_SAMPLE,
                style_class: 'gstack-header-title',
            }));
            boxedProbe.add_child(new St.Label({
                text: UI_WARMUP_GLYPH_SAMPLE,
                style_class: 'gstack-grid-label',
            }));
            boxedProbe.add_child(new St.Label({
                text: UI_WARMUP_GLYPH_SAMPLE,
                style_class: 'gstack-list-name',
            }));
            boxedProbe.add_child(new St.Label({
                text: '01/01/26 12:34',
                style_class: 'gstack-list-meta',
            }));
            boxedProbe.add_child(new St.Label({
                text: UI_WARMUP_GLYPH_SAMPLE,
                style_class: 'gstack-footer-label',
            }));

            const symBox = new St.BoxLayout();
            for (const iconName of UI_WARMUP_SYMBOLIC_ICONS) {
                symBox.add_child(new St.Icon({
                    icon_name: iconName,
                    icon_size: 16,
                }));
            }
            boxedProbe.add_child(symBox);
            root.add_child(boxedProbe);
        }

        if (iconsToWarm.length > 0) {
            const iconStrip = new St.BoxLayout();
            for (const { key, gicon, size } of iconsToWarm) {
                this._warmedIconKeys.add(key);
                iconStrip.add_child(new St.Icon({
                    gicon,
                    icon_size: size,
                }));
            }
            root.add_child(iconStrip);
        }

        this._warmupActor = root;
        Main.uiGroup.add_child(root);

        const scheduleCleanup = () => {
            if (this._warmupStageSignalId) {
                try {
                    global.stage.disconnect(this._warmupStageSignalId);
                } catch (_e) {
                    // Ignore
                }
                this._warmupStageSignalId = 0;
            }
            if (!this._warmupDestroyIdleId) {
                this._warmupDestroyIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._warmupDestroyIdleId = 0;
                    this._cleanupWarmup();
                    return GLib.SOURCE_REMOVE;
                });
            }
        };

        try {
            const probeX = monitor.x + 1;
            const probeY = monitor.y + 1;
            this._warmupStageSignalId = global.stage.connect('after-paint', (_stage, view) => {
                if (!stageViewContainsPoint(view, probeX, probeY))
                    return;
                scheduleCleanup();
            });
        } catch (_e) {
            this._warmupStageSignalId = 0;
        }

        this._warmupFallbackTimerId = GLib.timeout_add(GLib.PRIORITY_LOW, 250, () => {
            this._warmupFallbackTimerId = 0;
            this._cleanupWarmup();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearSwitchIdle() {
        if (this._switchIdleId) {
            GLib.Source.remove(this._switchIdleId);
            this._switchIdleId = 0;
        }
    }

    _clearReopenTimeout() {
        if (this._reopenTimeoutId) {
            GLib.Source.remove(this._reopenTimeoutId);
            this._reopenTimeoutId = 0;
        }
    }

    _handleQuickLook(entry, { stackItem, mode, pathStack = null, entries = null }) {
        this._clearReopenTimeout();

        const fileList = Array.isArray(entries) && entries.length > 0
            ? entries.filter(e => e && !e.isDir)
            : [entry];
        let currentIndex = fileList.findIndex(e => e.uri === entry.uri);
        if (currentIndex < 0) {
            fileList.unshift(entry);
            currentIndex = 0;
        }
        let currentUri = fileList[currentIndex].uri;

        quickLookEntry(entry, this._thumbnailCache, stackItem.monitorIndex, {
            onSushiOpened: () => {
                this.close(true);
            },
            onSelectionEvent: direction => {
                if (fileList.length <= 1)
                    return;

                // In Fan view (bottom/left/right dock), index 0 is at the bottom and N-1 is at the top,
                // so Up/Down must match the Fan's visual direction just like FanStackPopup._handleKeyPress.
                const isBottomUpFan = mode === 'fan' && stackItem.dockPosition !== St.Side.TOP;

                let delta = 0;
                if (direction === SUSHI_DIR_UP)
                    delta = isBottomUpFan ? 1 : -1;
                else if (direction === SUSHI_DIR_DOWN)
                    delta = isBottomUpFan ? -1 : 1;
                else if (direction === SUSHI_DIR_RIGHT || direction === SUSHI_DIR_TAB_FORWARD)
                    delta = 1;
                else if (direction === SUSHI_DIR_LEFT || direction === SUSHI_DIR_TAB_BACKWARD)
                    delta = -1;

                if (delta === 0)
                    return;

                const nextIndex = Math.max(0, Math.min(fileList.length - 1, currentIndex + delta));
                if (nextIndex === currentIndex)
                    return;

                currentIndex = nextIndex;
                const nextEntry = fileList[currentIndex];
                currentUri = nextEntry.uri;
                updateQuickLookEntry(nextEntry);
            },
            onSushiClosed: () => {
                this._scheduleReopen({
                    stackItem,
                    mode,
                    pathStack,
                    selectedUri: currentUri,
                });
            },
        });
    }

    _scheduleReopen({ stackItem, mode, pathStack, selectedUri }) {
        this._clearReopenTimeout();
        this._reopenTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            this._reopenTimeoutId = 0;
            if (this._activePopup)
                return GLib.SOURCE_REMOVE;
            if (Main.overview?.visible || Main.sessionMode?.isLocked)
                return GLib.SOURCE_REMOVE;

            const anchor = stackItem?.anchorActor;
            if (!anchor?.get_stage?.())
                return GLib.SOURCE_REMOVE;

            // If Dash to Dock auto-hid while Sushi was open, wake it briefly before opening
            if (!anchor.mapped && stackItem.dock?.showDock) {
                stackItem.dock.showDock();
                this._reopenTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 160, () => {
                    this._reopenTimeoutId = 0;
                    if (!this._activePopup && !Main.overview?.visible && !Main.sessionMode?.isLocked &&
                        stackItem.anchorActor?.get_stage?.()) {
                        this.open(stackItem, mode, null, {
                            initialPathStack: pathStack,
                            initialSelectedUri: selectedUri,
                        });
                    }
                    return GLib.SOURCE_REMOVE;
                });
                return GLib.SOURCE_REMOVE;
            }

            this.open(stackItem, mode, null, {
                initialPathStack: pathStack,
                initialSelectedUri: selectedUri,
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    setStackItemsProvider(fn) {
        this._getStackItems = fn;
    }

    isOpenFor(stackItem) {
        return this._activePopup !== null && this._activeItem === stackItem;
    }

    toggle(stackItem) {
        cancelQuickLookWatch();
        this._clearReopenTimeout();
        if (this.isOpenFor(stackItem)) {
            this.close(true);
            return;
        }
        this.open(stackItem);
    }

    open(stackItem, forcedMode = null, initialPath = null, { initialPathStack = null, initialSelectedUri = null } = {}) {
        cancelQuickLookWatch();
        this._clearReopenTimeout();
        this.close(false);

        const cfg = stackItem.config;
        const entries = stackItem.model.entries;
        let mode = forcedMode || cfg.viewMode;

        if (mode === 'auto') {
            mode = entries.length <= (cfg.fanMaxItems || 8) ? 'fan' : 'grid';
        }

        this._activeItem = stackItem;

        if (mode === 'fan') {
            const popup = new FanStackPopup({
                stackItem,
                settings: this._settings,
                thumbnailCache: this._thumbnailCache,
                getStackItems: this._getStackItems,
                initialSelectedUri,
                onClosed: p => {
                    if (this._activePopup === p) {
                        this._activePopup = null;
                        this._activeItem = null;
                    }
                },
                onPendingDestroy: p => {
                    this._pendingDestroyPopups.add(p);
                },
                onPendingDestroyDone: p => {
                    this._pendingDestroyPopups.delete(p);
                },
                onOpenGrid: folderPath => {
                    this._clearSwitchIdle();
                    this._switchIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._switchIdleId = 0;
                        this.open(stackItem, 'grid', folderPath);
                        return GLib.SOURCE_REMOVE;
                    });
                },
                onQuickLook: (entry, ctx) => this._handleQuickLook(entry, ctx),
            });
            this._activePopup = popup;
            popup.open();
        } else {
            const popup = new BoxedStackPopup({
                stackItem,
                settings: this._settings,
                thumbnailCache: this._thumbnailCache,
                getStackItems: this._getStackItems,
                mode: mode === 'list' ? 'list' : 'grid',
                initialPath,
                initialPathStack,
                initialSelectedUri,
                onClosed: p => {
                    if (this._activePopup === p) {
                        this._activePopup = null;
                        this._activeItem = null;
                    }
                },
                onPendingDestroy: p => {
                    this._pendingDestroyPopups.add(p);
                },
                onPendingDestroyDone: p => {
                    this._pendingDestroyPopups.delete(p);
                },
                onSwitchMode: (newMode, currentPath) => {
                    this._clearSwitchIdle();
                    this._switchIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._switchIdleId = 0;
                        this.open(
                            stackItem,
                            newMode,
                            newMode === 'fan' ? null : currentPath
                        );
                        return GLib.SOURCE_REMOVE;
                    });
                },
                onQuickLook: (entry, ctx) => this._handleQuickLook(entry, ctx),
            });
            this._activePopup = popup;
            popup.open();
        }
    }

    close(animate = true) {
        this._clearSwitchIdle();
        if (this._activePopup) {
            const popup = this._activePopup;
            this._activePopup = null;
            this._activeItem = null;
            popup.close(animate);
        }
    }

    destroy() {
        cancelQuickLookWatch();
        this._clearReopenTimeout();
        this._clearSwitchIdle();
        this._cleanupWarmup();
        if (this._activePopup) {
            const popup = this._activePopup;
            this._activePopup = null;
            this._activeItem = null;
            popup.destroy();
        }
        for (const pending of Array.from(this._pendingDestroyPopups))
            pending.destroy();
        this._pendingDestroyPopups.clear();
        this._warmedIconKeys.clear();
        cleanupQuickLook();
        this._settings = null;
        this._thumbnailCache = null;
        this._getStackItems = null;
    }
}
