import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export const VIEW_MODES = Object.freeze(['auto', 'fan', 'grid', 'list']);
export const DISPLAY_MODES = Object.freeze(['stack', 'folder']);
export const SORT_MODES = Object.freeze(['date-modified', 'date-created', 'name', 'kind']);

export const DEFAULT_STACK_OPTIONS = Object.freeze({
    label: '',
    viewMode: 'auto',
    displayAs: 'stack',
    sortBy: 'date-modified',
    sortDescending: true,
    showHidden: false,
    maxItems: 40,
    fanMaxItems: 8,
    customIcon: '',
    showBadge: false,
});

/**
 * Expands a leading `~` to the current user's home directory.
 */
export function expandPath(path) {
    if (!path || typeof path !== 'string')
        return GLib.get_home_dir();

    if (path === '~')
        return GLib.get_home_dir();

    if (path.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]);

    return path;
}

/**
 * Compacts a path inside the user's home directory to `~/...` for portable storage.
 */
export function compactPath(path) {
    if (!path || typeof path !== 'string')
        return '';

    const home = GLib.get_home_dir();
    if (path === home)
        return '~';

    const prefix = home.endsWith('/') ? home : `${home}/`;
    if (path.startsWith(prefix))
        return `~/${path.slice(prefix.length)}`;

    return path;
}

/**
 * Resolves the display title of a stack (custom label or folder basename).
 */
export function getStackLabel(stack) {
    if (stack?.label && stack.label.trim().length > 0)
        return stack.label.trim();

    const expanded = expandPath(stack?.path ?? '');
    const file = Gio.File.new_for_path(expanded);
    return file.get_basename() || expanded || 'Stack';
}

/**
 * Builds the default initial stack (XDG Downloads directory, e.g. ~/Downloads or ~/Scaricati).
 */
export function createDefaultStacks() {
    const downloadsDir =
        GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
        GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);

    return [
        normalizeStack({
            id: 'downloads',
            path: compactPath(downloadsDir),
        }),
    ];
}

/**
 * Generates a unique stack ID based on folder name.
 */
export function generateStackId(path, existingStacks = []) {
    const base = (Gio.File.new_for_path(expandPath(path)).get_basename() || 'stack')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'stack';

    const used = new Set(existingStacks.map(s => s.id));
    if (!used.has(base))
        return base;

    let idx = 2;
    while (used.has(`${base}-${idx}`))
        idx++;
    return `${base}-${idx}`;
}

/**
 * Normalizes a stack configuration object with safe defaults.
 */
export function normalizeStack(raw, index = 0) {
    const obj = (raw && typeof raw === 'object') ? raw : {};
    const path = typeof obj.path === 'string' && obj.path.trim().length > 0
        ? obj.path.trim()
        : '~';

    const viewMode = VIEW_MODES.includes(obj.viewMode)
        ? obj.viewMode
        : DEFAULT_STACK_OPTIONS.viewMode;

    const displayAs = DISPLAY_MODES.includes(obj.displayAs)
        ? obj.displayAs
        : DEFAULT_STACK_OPTIONS.displayAs;

    const sortBy = SORT_MODES.includes(obj.sortBy)
        ? obj.sortBy
        : DEFAULT_STACK_OPTIONS.sortBy;

    const maxItems = Number.isInteger(obj.maxItems)
        ? Math.max(5, Math.min(200, obj.maxItems))
        : DEFAULT_STACK_OPTIONS.maxItems;

    const fanMaxItems = Number.isInteger(obj.fanMaxItems)
        ? Math.max(3, Math.min(14, obj.fanMaxItems))
        : DEFAULT_STACK_OPTIONS.fanMaxItems;

    return {
        id: typeof obj.id === 'string' && obj.id.trim().length > 0
            ? obj.id.trim()
            : `stack-${index + 1}`,
        path,
        label: typeof obj.label === 'string' ? obj.label : '',
        viewMode,
        displayAs,
        sortBy,
        sortDescending: typeof obj.sortDescending === 'boolean'
            ? obj.sortDescending
            : DEFAULT_STACK_OPTIONS.sortDescending,
        showHidden: typeof obj.showHidden === 'boolean'
            ? obj.showHidden
            : DEFAULT_STACK_OPTIONS.showHidden,
        maxItems,
        fanMaxItems,
        customIcon: typeof obj.customIcon === 'string' ? obj.customIcon.trim() : '',
        showBadge: typeof obj.showBadge === 'boolean'
            ? obj.showBadge
            : DEFAULT_STACK_OPTIONS.showBadge,
    };
}

/**
 * Loads stacks from GSettings; initializes default Downloads stack if unset.
 */
export function loadStacks(settings, initializeIfEmpty = true) {
    const raw = settings.get_string('stacks');
    if (!raw || raw.trim() === '') {
        const defaults = createDefaultStacks();
        if (initializeIfEmpty)
            saveStacks(settings, defaults);
        return defaults;
    }

    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed))
            return createDefaultStacks();

        return parsed.map((item, i) => normalizeStack(item, i));
    } catch (e) {
        console.error('[GStacks] Failed to parse stacks setting:', e);
        return createDefaultStacks();
    }
}

/**
 * Persists stacks array to GSettings.
 */
export function saveStacks(settings, stacks) {
    const normalized = stacks.map((item, i) => normalizeStack(item, i));
    settings.set_string('stacks', JSON.stringify(normalized));
}

/**
 * Updates a single stack by ID and saves to GSettings.
 */
export function updateStack(settings, stackId, patch) {
    const stacks = loadStacks(settings, false);
    const idx = stacks.findIndex(s => s.id === stackId);
    if (idx === -1)
        return false;

    stacks[idx] = normalizeStack({ ...stacks[idx], ...patch, id: stackId }, idx);
    saveStacks(settings, stacks);
    return true;
}
