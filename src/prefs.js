import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    DISPLAY_MODES,
    SORT_MODES,
    VIEW_MODES,
    compactPath,
    expandPath,
    generateStackId,
    getStackLabel,
    loadStacks,
    normalizeStack,
    saveStacks,
} from './stackConfig.js';

const SUPPORTED_DOCK_UUIDS = [
    'dash-to-dock@micxgx.gmail.com',
    'ubuntu-dock@ubuntu.com',
];

function isSupportedDockEnabled() {
    try {
        const shellSettings = new Gio.Settings({ schema_id: 'org.gnome.shell' });
        if (shellSettings.get_boolean('disable-user-extensions'))
            return false;
        const enabled = shellSettings.get_strv('enabled-extensions');
        return SUPPORTED_DOCK_UUIDS.some(uuid => enabled.includes(uuid));
    } catch (_e) {
        return true;
    }
}

function isNautilusCompanionInstalled() {
    const candidates = [
        GLib.build_filenamev([
            GLib.get_home_dir(),
            '.local', 'share', 'nautilus-python', 'extensions', 'nautilus_gstacks.py',
        ]),
        '/usr/share/nautilus-python/extensions/nautilus_gstacks.py',
    ];
    return candidates.some(p => Gio.File.new_for_path(p).query_exists(null));
}

export default class GStacksPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(660, 700);

        const cancellable = new Gio.Cancellable();
        window.connect('close-request', () => {
            cancellable.cancel();
            return false;
        });

        this._buildStacksPage(window, settings, cancellable);
        this._buildAppearancePage(window, settings);
    }

    _buildStacksPage(window, settings, cancellable) {
        const page = new Adw.PreferencesPage({
            title: _('Stacks'),
            icon_name: 'folder-symbolic',
        });
        window.add(page);

        // Warn clearly if Dash to Dock / Ubuntu Dock is not active
        if (!isSupportedDockEnabled()) {
            const warnGroup = new Adw.PreferencesGroup();
            const warnRow = new Adw.ActionRow({
                title: _('Dash to Dock is not active'),
                subtitle: _('GStacks integrates directly into Dash to Dock or Ubuntu Dock. Enable Dash to Dock to see your pinned stacks.'),
                css_classes: ['warning'],
            });
            warnRow.add_prefix(new Gtk.Image({
                icon_name: 'dialog-warning-symbolic',
                valign: Gtk.Align.CENTER,
            }));
            warnGroup.add(warnRow);
            page.add(warnGroup);
        }

        const viewLabels = [
            _('Automatic (Fan → Grid)'),
            _('Fan'),
            _('Grid'),
            _('List'),
        ];
        const displayLabels = [
            _('Stack (Layered Preview)'),
            _('Folder Icon'),
        ];
        const sortLabels = [
            _('Date Modified'),
            _('Date Added'),
            _('Name'),
            _('Kind'),
        ];

        const headerGroup = new Adw.PreferencesGroup({
            title: _('Pinned Folder Stacks'),
            description: _('Add folders to display as interactive macOS-style stacks inside Dash to Dock.'),
        });

        const addButton = new Gtk.Button({
            label: _('Add Folder'),
            icon_name: 'folder-new-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        headerGroup.set_header_suffix(addButton);
        page.add(headerGroup);

        let stackRows = [];
        let ignoreNextChange = false;

        const saveWithoutRebuild = stacks => {
            ignoreNextChange = true;
            saveStacks(settings, stacks);
            ignoreNextChange = false;
        };

        const pickFolder = (initialPath, onPicked) => {
            const dialog = new Gtk.FileDialog({
                title: _('Choose Folder for Stack'),
                modal: true,
            });
            if (initialPath) {
                try {
                    dialog.set_initial_folder(Gio.File.new_for_path(expandPath(initialPath)));
                } catch (_e) {
                    // Ignore invalid initial path
                }
            }
            dialog.select_folder(window, cancellable, (dlg, res) => {
                try {
                    const folder = dlg.select_folder_finish(res);
                    const path = folder?.get_path();
                    if (path)
                        onPicked(compactPath(path));
                } catch (_e) {
                    // User cancelled
                }
            });
        };

        const rebuildList = () => {
            for (const row of stackRows)
                headerGroup.remove(row);
            stackRows = [];

            const stacks = loadStacks(settings, true);

            if (stacks.length === 0) {
                const emptyRow = new Adw.ActionRow({
                    title: _('No stacks configured'),
                    subtitle: _('Click "Add Folder" to pin your first folder stack to Dash to Dock.'),
                });
                headerGroup.add(emptyRow);
                stackRows.push(emptyRow);
                return;
            }

            stacks.forEach((stack, index) => {
                const expander = new Adw.ExpanderRow({
                    title: getStackLabel(stack),
                    subtitle: stack.path,
                });

                const controls = new Gtk.Box({
                    spacing: 4,
                    valign: Gtk.Align.CENTER,
                });

                const upBtn = new Gtk.Button({
                    icon_name: 'go-up-symbolic',
                    tooltip_text: _('Move stack up'),
                    sensitive: index > 0,
                    css_classes: ['flat'],
                });
                upBtn.connect('clicked', () => {
                    const list = loadStacks(settings, false);
                    if (index <= 0 || index >= list.length)
                        return;
                    [list[index - 1], list[index]] = [list[index], list[index - 1]];
                    saveStacks(settings, list);
                });

                const downBtn = new Gtk.Button({
                    icon_name: 'go-down-symbolic',
                    tooltip_text: _('Move stack down'),
                    sensitive: index < stacks.length - 1,
                    css_classes: ['flat'],
                });
                downBtn.connect('clicked', () => {
                    const list = loadStacks(settings, false);
                    if (index < 0 || index >= list.length - 1)
                        return;
                    [list[index], list[index + 1]] = [list[index + 1], list[index]];
                    saveStacks(settings, list);
                });

                const removeBtn = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    tooltip_text: _('Remove stack'),
                    css_classes: ['flat', 'destructive-action'],
                });
                removeBtn.connect('clicked', () => {
                    const list = loadStacks(settings, false).filter(s => s.id !== stack.id);
                    saveStacks(settings, list);
                });

                controls.append(upBtn);
                controls.append(downBtn);
                controls.append(removeBtn);
                expander.add_suffix(controls);

                const mutateStack = patch => {
                    const list = loadStacks(settings, false);
                    const idx = list.findIndex(s => s.id === stack.id);
                    if (idx === -1)
                        return;
                    list[idx] = normalizeStack({ ...list[idx], ...patch, id: stack.id }, idx);
                    expander.set_title(getStackLabel(list[idx]));
                    expander.set_subtitle(list[idx].path);
                    saveWithoutRebuild(list);
                };

                // Folder path chooser row
                const pathRow = new Adw.ActionRow({
                    title: _('Folder'),
                    subtitle: stack.path,
                });
                const browseBtn = new Gtk.Button({
                    label: _('Choose…'),
                    valign: Gtk.Align.CENTER,
                });
                browseBtn.connect('clicked', () => {
                    pickFolder(stack.path, chosenPath => {
                        stack.path = chosenPath;
                        pathRow.set_subtitle(chosenPath);
                        mutateStack({ path: chosenPath });
                    });
                });
                pathRow.add_suffix(browseBtn);
                expander.add_row(pathRow);

                // Custom Label
                const labelRow = new Adw.EntryRow({
                    title: _('Custom Label (optional)'),
                    text: stack.label || '',
                });
                labelRow.connect('changed', () => {
                    mutateStack({ label: labelRow.get_text() });
                });
                expander.add_row(labelRow);

                // Display As
                const displayRow = new Adw.ComboRow({
                    title: _('Dock Icon Style'),
                    model: new Gtk.StringList({ strings: displayLabels }),
                    selected: Math.max(0, DISPLAY_MODES.indexOf(stack.displayAs)),
                });
                displayRow.connect('notify::selected', () => {
                    const mode = DISPLAY_MODES[displayRow.get_selected()] ?? 'stack';
                    mutateStack({ displayAs: mode });
                });
                expander.add_row(displayRow);

                // Optional Item Count Badge
                const badgeRow = new Adw.SwitchRow({
                    title: _('Show Item Count Badge'),
                    subtitle: _('Display a small counter badge on the dock icon'),
                    active: !!stack.showBadge,
                });
                badgeRow.connect('notify::active', () => {
                    mutateStack({ showBadge: badgeRow.get_active() });
                });
                expander.add_row(badgeRow);

                // Optional Custom Folder Icon
                const iconRow = new Adw.EntryRow({
                    title: _('Custom Folder Icon (name or image path)'),
                    text: stack.customIcon || '',
                });
                iconRow.connect('changed', () => {
                    mutateStack({ customIcon: iconRow.get_text().trim() });
                });
                const pickIconBtn = new Gtk.Button({
                    icon_name: 'document-open-symbolic',
                    tooltip_text: _('Choose custom icon image'),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                });
                pickIconBtn.connect('clicked', () => {
                    const dlg = new Gtk.FileDialog({
                        title: _('Choose Custom Icon Image'),
                        modal: true,
                    });
                    const filter = new Gtk.FileFilter();
                    filter.set_name(_('Images (PNG, SVG, WebP)'));
                    filter.add_mime_type('image/png');
                    filter.add_mime_type('image/svg+xml');
                    filter.add_mime_type('image/webp');
                    filter.add_mime_type('image/jpeg');
                    const filters = new Gio.ListStore({ item_type: Gtk.FileFilter });
                    filters.append(filter);
                    dlg.set_filters(filters);

                    dlg.open(window, cancellable, (d, res) => {
                        try {
                            const f = d.open_finish(res);
                            const p = f?.get_path();
                            if (p)
                                iconRow.set_text(compactPath(p));
                        } catch (_e) {
                            // Cancelled
                        }
                    });
                });
                const clearIconBtn = new Gtk.Button({
                    icon_name: 'edit-clear-symbolic',
                    tooltip_text: _('Reset to default folder icon'),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                });
                clearIconBtn.connect('clicked', () => {
                    iconRow.set_text('');
                });
                iconRow.add_suffix(pickIconBtn);
                iconRow.add_suffix(clearIconBtn);
                expander.add_row(iconRow);

                // View Content As
                const viewRow = new Adw.ComboRow({
                    title: _('View Content As'),
                    model: new Gtk.StringList({ strings: viewLabels }),
                    selected: Math.max(0, VIEW_MODES.indexOf(stack.viewMode)),
                });
                viewRow.connect('notify::selected', () => {
                    const mode = VIEW_MODES[viewRow.get_selected()] ?? 'auto';
                    mutateStack({ viewMode: mode });
                });
                expander.add_row(viewRow);

                // Sort By
                const sortRow = new Adw.ComboRow({
                    title: _('Sort By'),
                    model: new Gtk.StringList({ strings: sortLabels }),
                    selected: Math.max(0, SORT_MODES.indexOf(stack.sortBy)),
                });
                sortRow.connect('notify::selected', () => {
                    const mode = SORT_MODES[sortRow.get_selected()] ?? 'date-modified';
                    mutateStack({ sortBy: mode });
                });
                expander.add_row(sortRow);

                // Reverse Order
                const reverseRow = new Adw.SwitchRow({
                    title: _('Reverse Sort Order'),
                    subtitle: _('Newest / Z–A first when enabled'),
                    active: stack.sortDescending,
                });
                reverseRow.connect('notify::active', () => {
                    mutateStack({ sortDescending: reverseRow.get_active() });
                });
                expander.add_row(reverseRow);

                // Show Hidden Files
                const hiddenRow = new Adw.SwitchRow({
                    title: _('Show Hidden Files'),
                    active: stack.showHidden,
                });
                hiddenRow.connect('notify::active', () => {
                    mutateStack({ showHidden: hiddenRow.get_active() });
                });
                expander.add_row(hiddenRow);

                // Max items in Grid/List
                const maxItemsRow = new Adw.SpinRow({
                    title: _('Max Items (Grid & List)'),
                    adjustment: new Gtk.Adjustment({
                        lower: 5,
                        upper: 200,
                        step_increment: 5,
                        value: stack.maxItems,
                    }),
                });
                maxItemsRow.connect('notify::value', () => {
                    mutateStack({ maxItems: Math.round(maxItemsRow.get_value()) });
                });
                expander.add_row(maxItemsRow);

                // Max items in Fan
                const fanMaxRow = new Adw.SpinRow({
                    title: _('Max Items in Fan View'),
                    subtitle: _('In Automatic mode, switches to Grid above this count'),
                    adjustment: new Gtk.Adjustment({
                        lower: 3,
                        upper: 14,
                        step_increment: 1,
                        value: stack.fanMaxItems,
                    }),
                });
                fanMaxRow.connect('notify::value', () => {
                    mutateStack({ fanMaxItems: Math.round(fanMaxRow.get_value()) });
                });
                expander.add_row(fanMaxRow);

                headerGroup.add(expander);
                stackRows.push(expander);
            });
        };

        addButton.connect('clicked', () => {
            pickFolder('~', chosenPath => {
                const list = loadStacks(settings, true);
                const id = generateStackId(chosenPath, list);
                list.push(normalizeStack({ id, path: chosenPath }, list.length));
                saveStacks(settings, list);
            });
        });

        const sigId = settings.connect('changed::stacks', () => {
            if (!ignoreNextChange)
                rebuildList();
        });
        window.connect('close-request', () => {
            settings.disconnect(sigId);
            return false;
        });

        rebuildList();
    }

    _buildAppearancePage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: _('Appearance'),
            icon_name: 'preferences-desktop-appearance-symbolic',
        });
        window.add(page);

        // Dock integration group
        const dockGroup = new Adw.PreferencesGroup({
            title: _('Dash to Dock Integration'),
        });

        const placementValues = ['end', 'before-trash', 'start'];
        const currentPlacement = settings.get_string('dock-placement');
        const placementRow = new Adw.ComboRow({
            title: _('Position in Dock'),
            subtitle: _('Place folder stacks at the end, before the Trash (macOS style), or at the start of the dock'),
            model: new Gtk.StringList({
                strings: [
                    _('End (After Apps)'),
                    _('Before Trash (macOS Style)'),
                    _('Start (Before Apps)'),
                ],
            }),
            selected: Math.max(0, placementValues.indexOf(currentPlacement)),
        });
        placementRow.connect('notify::selected', () => {
            const val = placementValues[placementRow.get_selected()] ?? 'end';
            settings.set_string('dock-placement', val);
        });
        dockGroup.add(placementRow);

        const sepRow = new Adw.SwitchRow({
            title: _('Show Separator'),
            subtitle: _('Display a subtle divider between application icons and stacks'),
        });
        settings.bind('show-separator', sepRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        dockGroup.add(sepRow);

        const closeOnOpenRow = new Adw.SwitchRow({
            title: _('Close Stack After Opening a File'),
            subtitle: _('Dismiss the stack popup automatically once a file is launched'),
        });
        settings.bind('close-on-open', closeOnOpenRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        dockGroup.add(closeOnOpenRow);

        const bounceRow = new Adw.SwitchRow({
            title: _('Bounce Icon on New File'),
            subtitle: _('Play a macOS-style bounce animation when a new file arrives in a stack'),
        });
        settings.bind('bounce-on-new-file', bounceRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        dockGroup.add(bounceRow);

        page.add(dockGroup);

        // Previews & Views group
        const viewsGroup = new Adw.PreferencesGroup({
            title: _('Previews & Views'),
        });

        const thumbRow = new Adw.SwitchRow({
            title: _('Show File Thumbnails'),
            subtitle: _('Load async previews for images, videos, and documents'),
        });
        settings.bind('show-thumbnails', thumbRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        viewsGroup.add(thumbRow);

        const gridSizeRow = new Adw.SpinRow({
            title: _('Grid Icon Size (px)'),
            adjustment: new Gtk.Adjustment({
                lower: 44,
                upper: 128,
                step_increment: 4,
            }),
        });
        settings.bind('grid-icon-size', gridSizeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        viewsGroup.add(gridSizeRow);

        const gridColsRow = new Adw.SpinRow({
            title: _('Grid Columns'),
            adjustment: new Gtk.Adjustment({
                lower: 3,
                upper: 10,
                step_increment: 1,
            }),
        });
        settings.bind('grid-columns', gridColsRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        viewsGroup.add(gridColsRow);

        const fanCurveRow = new Adw.SpinRow({
            title: _('Fan Arc Curvature (px)'),
            subtitle: _('Set to 0 for a straight vertical fan, or higher for a classic macOS curve'),
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 48,
                step_increment: 2,
            }),
        });
        settings.bind('fan-curve', fanCurveRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        viewsGroup.add(fanCurveRow);

        page.add(viewsGroup);

        // Integration status group
        const statusGroup = new Adw.PreferencesGroup({
            title: _('Integrations'),
        });

        const nautilusInstalled = isNautilusCompanionInstalled();
        const nautilusRow = new Adw.ActionRow({
            title: _('Nautilus Companion Extension'),
            subtitle: nautilusInstalled
                ? _('Installed — bidirectional Files ↔ GStacks drag & drop and context menus enabled.')
                : _('Not installed — optional companion available at github.com/ihpled/gstacks for Nautilus drag & drop and context menus.'),
        });
        nautilusRow.add_prefix(new Gtk.Image({
            icon_name: nautilusInstalled ? 'emblem-ok-symbolic' : 'dialog-information-symbolic',
            valign: Gtk.Align.CENTER,
        }));
        statusGroup.add(nautilusRow);
        page.add(statusGroup);
    }
}
