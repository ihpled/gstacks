#!/bin/bash
set -euo pipefail

UUID="gstacks@mcast.gnomext.com"
INSTALL_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
SRC_DIR="$PROJECT_ROOT/src"

FILES_TO_INSTALL=(
    extension.js
    prefs.js
    metadata.json
    stylesheet.css
    schemas
    locale
    stackConfig.js
    folderModel.js
    thumbnails.js
    cardSurface.js
    fileActions.js
    dbusBridge.js
    stackIcon.js
    stackViews.js
    dockBridge.js
)

ZIP_MODE=false
LINK_MODE=false
case "${1:-}" in
    --zip)
        ZIP_MODE=true
        ;;
    --link)
        LINK_MODE=true
        ;;
esac

echo "Building GStacks ($UUID)..."

echo "Compiling GSettings schemas..."
glib-compile-schemas "$SRC_DIR/schemas/"

echo "Compiling translations..."
rm -rf "$SRC_DIR/locale"
mkdir -p "$SRC_DIR/locale"
if [ -d "$PROJECT_ROOT/po" ]; then
    for po_file in "$PROJECT_ROOT"/po/*.po; do
        [ -f "$po_file" ] || continue
        lang="$(basename "$po_file" .po)"
        mo_dir="$SRC_DIR/locale/$lang/LC_MESSAGES"
        mkdir -p "$mo_dir"
        msgfmt -o "$mo_dir/gstacks.mo" "$po_file"
    done
fi

cd "$SRC_DIR"

if [ "$ZIP_MODE" = true ]; then
    mkdir -p "$PROJECT_ROOT/temp"
    ZIP_FILE="$PROJECT_ROOT/temp/${UUID}.zip"
    rm -f "$ZIP_FILE"
    echo "Creating zip package: $ZIP_FILE"
    zip -r "$ZIP_FILE" "${FILES_TO_INSTALL[@]}" -x "schemas/gschemas.compiled"
    echo "Package created: $ZIP_FILE"
else
    mkdir -p "$(dirname "$INSTALL_DIR")"
    if [ "$LINK_MODE" = true ]; then
        echo "Symlinking $INSTALL_DIR -> $SRC_DIR..."
        rm -rf "$INSTALL_DIR"
        ln -s "$SRC_DIR" "$INSTALL_DIR"
    else
        echo "Installing to $INSTALL_DIR..."
        if [ -L "$INSTALL_DIR" ]; then
            rm -f "$INSTALL_DIR"
        fi
        mkdir -p "$INSTALL_DIR"
        rm -rf "${INSTALL_DIR:?}"/*
        cp -r "${FILES_TO_INSTALL[@]}" "$INSTALL_DIR/"
    fi

    PENDING_UPDATE_DIR="$HOME/.local/share/gnome-shell/extension-updates/$UUID"
    if [ -d "$PENDING_UPDATE_DIR" ]; then
        echo "Removing pending online update at $PENDING_UPDATE_DIR..."
        rm -rf "$PENDING_UPDATE_DIR"
    fi

    NAUTILUS_EXT_SRC="$PROJECT_ROOT/nautilus/nautilus_gstacks.py"
    NAUTILUS_EXT_DIR="$HOME/.local/share/nautilus-python/extensions"
    NAUTILUS_EXT_DST="$NAUTILUS_EXT_DIR/nautilus_gstacks.py"
    if [ -f "$NAUTILUS_EXT_SRC" ]; then
        mkdir -p "$NAUTILUS_EXT_DIR"
        if [ "$LINK_MODE" = true ]; then
            echo "Symlinking Nautilus companion $NAUTILUS_EXT_DST -> $NAUTILUS_EXT_SRC..."
            rm -f "$NAUTILUS_EXT_DST"
            ln -s "$NAUTILUS_EXT_SRC" "$NAUTILUS_EXT_DST"
        else
            echo "Installing Nautilus companion to $NAUTILUS_EXT_DST..."
            rm -f "$NAUTILUS_EXT_DST"
            cp "$NAUTILUS_EXT_SRC" "$NAUTILUS_EXT_DST"
        fi
    fi

    echo "Installation complete!"
    echo "Enable with: gnome-extensions enable $UUID"
fi
