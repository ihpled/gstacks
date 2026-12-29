<p align="center">
  <img src="assets/icon-128.png" alt="GStacks Icon" width="96" />
</p>

<h1 align="center">GStacks</h1>

<p align="center">
  <strong>macOS-style Folder Stacks for GNOME Dash to Dock</strong> (<code>gstacks@mcast.gnomext.com</code>)
</p>

Pin any folder (`Downloads`, `Documents`, `Pictures`, project folders, …) directly into **Dash to Dock** or **Ubuntu Dock** as an interactive Stack with live folder monitoring, layered stack preview icons, async thumbnails, Quick Look, keyboard navigation, and bidirectional Drag & Drop.

<p align="center">
  <img src="assets/screenshot.png" alt="GStacks Fan view in GNOME Dash to Dock" width="780" />
</p>

## Features

- **Native Dash to Dock Companion**:
  - Automatically attaches to Dash to Dock / Ubuntu Dock across all monitors and dock positions (Bottom, Top, Left, Right).
  - Syncs icon sizes, themes, and screen lock/unlock rebuilds; locks autohide/intellihide while a stack is open.
  - Plays a subtle macOS-style **bounce animation** when new files arrive in a watched folder (configurable).
- **Layered Stack & Custom Folder Icons**:
  - Display each stack as a **layered pile** of its top 3 files/thumbnails or as a **folder icon** (with optional custom icon name/image and item-count badge).
- **Three Views + Automatic Mode**:
  - **Fan**: Curved arc of floating preview cards and pill labels animated smoothly out of the dock icon, mirroring automatically on the left or right half of the screen.
  - **Grid**: Scrollable thumbnail grid with subfolder drill-down, live type-ahead filter, Back navigation, and quick mode switcher.
  - **List**: Compact scrollable list with thumbnails, modified dates, and subfolder chevrons.
  - **Automatic**: Opens as **Fan** when a folder has few items, and switches to **Grid** when it has many.
- **Quick Look & Keyboard Navigation**:
  - Press **`Space`** on a highlighted/hovered file (or choose *Quick Look* from right-click) to preview via **GNOME Sushi** (`org.gnome.NautilusPreviewer`), with an automatic built-in image lightbox fallback.
  - Arrow keys (`↑`/`↓`/`←`/`→`), `Enter` to open, `Backspace` to go up a subfolder, `Ctrl+F` or just start typing to filter live in Grid/List, `Esc` to dismiss.
- **Bidirectional Drag & Drop**:
  - **Stack → Desktop (`gtk4-ding`)**: Drag any file out of Fan, Grid, or List onto your Desktop (`~/Desktop`) to move (or hold **`Ctrl`** to copy) safely without overwriting existing files.
  - **Desktop (`gtk4-ding`) → Stack**: Drag desktop files directly onto any GStack icon in the dock.
  - **Stack ↔ Nautilus (GNOME Files)**: Enabled automatically via the included Python companion extension (`nautilus/nautilus_gstacks.py`), which also adds *Send to Stack* and *Pin Folder to GStacks* to Nautilus's right-click menu.
  - **Stack → Stack & Stack → Trash**: Move/copy files between pinned stacks or drop straight onto Dash to Dock's Trash icon.
- **Async Everything & i18n**:
  - Uses `Gio.FileMonitor`, async directory enumeration, off-thread `GdkPixbuf` decoding, and Freedesktop `Thumbnailer1` D-Bus generation so GNOME Shell never stutters.
  - Full `gettext` internationalization (English default + Italian `po/it.po`).

## Installation

### Requirements

- GNOME Shell **45 – 51**
- **Dash to Dock** (`dash-to-dock@micxgx.gmail.com`) or **Ubuntu Dock** (`ubuntu-dock@ubuntu.com`)
- Optional: `sushi` (for Quick Look), `nautilus-python` (for Nautilus ↔ GStacks drag & drop and context menus), `gtk4-ding` (for Desktop icon integration)

### Build & Install from Source

```bash
git clone https://github.com/ihpled/gstacks.git
cd gstacks
chmod +x scripts/install.sh
./scripts/install.sh
```

This compiles GSettings schemas and translations, installs the GNOME Shell extension into `~/.local/share/gnome-shell/extensions/gstacks@mcast.gnomext.com/`, and installs the Nautilus companion into `~/.local/share/nautilus-python/extensions/nautilus_gstacks.py`.

Then restart your GNOME session (log out & log in on Wayland) and enable GStacks:

```bash
gnome-extensions enable gstacks@mcast.gnomext.com
nautilus -q
```

### Optional: Nautilus Companion Extension (for EGO Installs)

If you installed GStacks from [extensions.gnome.org](https://extensions.gnome.org/) and want bidirectional **Files (Nautilus) ↔ GStacks** drag & drop plus the *Send to Stack* and *Pin Folder to GStacks* right-click menu entries, install `nautilus-python` (`python3-nautilus` on Debian/Ubuntu, `nautilus-python` on Fedora/Arch) and download the companion script:

```bash
mkdir -p ~/.local/share/nautilus-python/extensions
curl -fsSL https://raw.githubusercontent.com/ihpled/gstacks/main/nautilus/nautilus_gstacks.py \
  -o ~/.local/share/nautilus-python/extensions/nautilus_gstacks.py
nautilus -q
```

To remove it later:

```bash
rm -f ~/.local/share/nautilus-python/extensions/nautilus_gstacks.py
nautilus -q
```

### Create a Release Package (`.zip`)

```bash
./scripts/install.sh --zip
```

Produces `temp/gstacks@mcast.gnomext.com.zip` ready for upload to [extensions.gnome.org](https://extensions.gnome.org/).

## Keyboard Shortcuts

| Context | Key | Action |
|---|---|---|
| Grid / List / Fan | `↑` `↓` (`←` `→` in Grid) | Navigate items |
| Grid / List / Fan | `Enter` | Open file / enter subfolder |
| Grid / List / Fan | `Space` | Quick Look preview (`sushi` / lightbox) |
| Grid / List | `Ctrl+F` or type characters | Filter files live |
| Grid / List | `Backspace` | Go up one subfolder |
| Any view | `Esc` | Clear filter → go up → close stack |
| During Drag | `Ctrl` | Switch Move ↔ Copy |
| During Drag | `Esc` | Cancel drag |

## License

GNU General Public License v3.0 — see [LICENSE](LICENSE).
