"""
GStacks Nautilus Companion Extension (Nautilus 4.1 / GTK4)

Provides bidirectional Drag & Drop and context-menu integration between
GNOME Files (Nautilus) and the GStacks GNOME Shell extension:

1. Nautilus -> GStacks D&D:
   Hooks Gtk.DragSource on Nautilus file views via capture-phase click pick,
   forwards pointer hover/drop to `com.gnomext.gstacks.Shell` over D-Bus so
   files dragged from Nautilus onto any GStack icon (or Trash) in Dash to Dock
   move/copy cleanly with live highlight and without snap-back animation.
2. GStacks -> Nautilus D&D:
   Exports `com.gnomext.gstacks.NautilusBridge.GetOpenWindows()` over D-Bus so
   files dragged out of a GStack can be dropped directly into any open Nautilus
   window's current folder.
3. Context Menu (Nautilus.MenuProvider):
   - "Send to Stack" submenu (Move / Copy selected files to any configured stack)
   - "Pin Folder to GStacks" / "Remove from GStacks" for folders & backgrounds
"""

import json
import os
import re
import weakref

import gi

gi.require_version("GObject", "2.0")
gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
gi.require_version("Nautilus", "4.1")

from gi.repository import Gdk, Gio, GLib, GObject, Gtk, Nautilus  # noqa: E402

SHELL_BUS_NAME = "com.gnomext.gstacks.Shell"
SHELL_OBJECT_PATH = "/com/gnomext/gstacks/Shell"
SHELL_INTERFACE = "com.gnomext.gstacks.Shell"

NAUTILUS_BUS_NAME = "com.gnomext.gstacks.NautilusBridge"
NAUTILUS_OBJECT_PATH = "/com/gnomext/gstacks/NautilusBridge"

NAUTILUS_BRIDGE_XML = """
<node>
  <interface name="com.gnomext.gstacks.NautilusBridge">
    <method name="GetOpenWindows">
      <arg type="a(ss)" name="windows" direction="out"/>
    </method>
  </interface>
</node>
"""

GSTACKS_UUID = "gstacks@mcast.gnomext.com"
GSTACKS_SCHEMA_ID = "org.gnome.shell.extensions.gstacks"
POLL_INTERVAL_MS = 60


# -----------------------------------------------------------------------------
# Pure Helpers (testable standalone outside Nautilus)
# -----------------------------------------------------------------------------

def expand_path(path):
    if not path:
        return os.path.expanduser("~")
    return os.path.expanduser(path)


def compact_path(path):
    if not path:
        return ""
    home = os.path.expanduser("~")
    if path == home:
        return "~"
    prefix = home if home.endswith("/") else home + "/"
    if path.startswith(prefix):
        return "~/" + path[len(prefix):]
    return path


def get_stack_label(stack):
    label = (stack.get("label") or "").strip()
    if label:
        return label
    expanded = expand_path(stack.get("path", ""))
    return os.path.basename(expanded.rstrip("/")) or expanded or "Stack"


def generate_stack_id(path, existing_stacks):
    base = os.path.basename(expand_path(path).rstrip("/")) or "stack"
    slug = re.sub(r"[^a-z0-9_-]+", "-", base.lower()).strip("-") or "stack"
    used = {s.get("id") for s in existing_stacks if isinstance(s, dict)}
    if slug not in used:
        return slug
    idx = 2
    while f"{slug}-{idx}" in used:
        idx += 1
    return f"{slug}-{idx}"


def get_gstacks_settings():
    """Loads org.gnome.shell.extensions.gstacks from the installed extension schema dir."""
    candidate_dirs = [
        os.path.expanduser(f"~/.local/share/gnome-shell/extensions/{GSTACKS_UUID}/schemas"),
        f"/usr/share/gnome-shell/extensions/{GSTACKS_UUID}/schemas",
    ]
    default_source = Gio.SettingsSchemaSource.get_default()
    for schema_dir in candidate_dirs:
        if os.path.isfile(os.path.join(schema_dir, "gschemas.compiled")):
            try:
                source = Gio.SettingsSchemaSource.new_from_directory(
                    schema_dir, default_source, False
                )
                schema = source.lookup(GSTACKS_SCHEMA_ID, False)
                if schema is not None:
                    return Gio.Settings.new_full(schema, None, None)
            except Exception:
                pass
    if default_source is not None:
        schema = default_source.lookup(GSTACKS_SCHEMA_ID, True)
        if schema is not None:
            return Gio.Settings.new_full(schema, None, None)
    return None


def load_stacks():
    settings = get_gstacks_settings()
    if settings is None:
        return []
    raw = settings.get_string("stacks")
    if not raw or not raw.strip():
        return []
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except Exception:
        return []


def save_stacks(stacks):
    settings = get_gstacks_settings()
    if settings is None:
        return False
    settings.set_string("stacks", json.dumps(stacks))
    return True


def resolve_unique_child(target_dir_file, basename):
    candidate = target_dir_file.get_child(basename)
    if not candidate.query_exists(None):
        return candidate
    stem, ext = os.path.splitext(basename)
    for i in range(2, 1000):
        candidate = target_dir_file.get_child(f"{stem} ({i}){ext}")
        if not candidate.query_exists(None):
            return candidate
    return target_dir_file.get_child(f"{stem}-copy{ext}")


def transfer_uris_to_dir(uris, target_dir_path, copy=False):
    """Moves or copies local file URIs into `target_dir_path` safely."""
    target_dir = Gio.File.new_for_path(expand_path(target_dir_path))
    moved = 0
    for uri in uris:
        try:
            src = Gio.File.new_for_uri(uri)
            src_path = src.get_path()
            if not src_path:
                continue
            parent = src.get_parent()
            if not copy and parent is not None and parent.equal(target_dir):
                continue
            info = src.query_info(
                "standard::name,standard::type",
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                None,
            )
            is_dir = info.get_file_type() == Gio.FileType.DIRECTORY
            if is_dir and (src.equal(target_dir) or target_dir.has_prefix(src)):
                continue
            dest = resolve_unique_child(target_dir, info.get_name())
            if copy:
                _copy_recursive(src, dest, is_dir)
            else:
                src.move(dest, Gio.FileCopyFlags.NONE, None, None)
            moved += 1
        except Exception as e:
            print(f"[GStacks-Nautilus] Transfer error for {uri}: {e}")
    return moved


def _copy_recursive(src, dest, is_dir):
    if not is_dir:
        src.copy(dest, Gio.FileCopyFlags.NONE, None, None)
        return
    dest.make_directory_with_parents(None)
    en = src.enumerate_children(
        "standard::name,standard::type",
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        None,
    )
    try:
        while True:
            info = en.next_file(None)
            if info is None:
                break
            name = info.get_name()
            child_is_dir = info.get_file_type() == Gio.FileType.DIRECTORY
            _copy_recursive(src.get_child(name), dest.get_child(name), child_is_dir)
    finally:
        en.close(None)


# -----------------------------------------------------------------------------
# Nautilus 51 Widget Inspection Helpers
# -----------------------------------------------------------------------------

def _type_name(obj):
    try:
        return GObject.type_name(obj)
    except Exception:
        return ""


def _walk_widgets(root):
    stack = [root]
    while stack:
        w = stack.pop()
        if w is None:
            continue
        yield w
        child = w.get_first_child()
        while child is not None:
            stack.append(child)
            child = child.get_next_sibling()


def _active_slot_of(win):
    try:
        return win.get_property("active-slot")
    except Exception:
        return None


def _slot_location_uri(slot):
    if slot is None:
        return ""
    try:
        loc = slot.get_property("location")
        return loc.get_uri() if loc is not None else ""
    except Exception:
        return ""


def _extract_selected_uris(slot):
    if slot is None:
        return []
    fv = None
    for w in _walk_widgets(slot):
        if _type_name(w) == "NautilusFilesView":
            fv = w
            break
    if fv is None:
        return []

    model = None
    for w in _walk_widgets(fv):
        if isinstance(w, (Gtk.GridView, Gtk.ListView)):
            model = w.get_model()
            if model is not None:
                break
    if model is None:
        return []

    bitset = model.get_selection()
    if bitset is None or bitset.get_size() == 0:
        return []

    uris = []
    ok, it, pos = Gtk.BitsetIter.init_first(bitset)
    while ok:
        raw = model.get_item(pos)
        if isinstance(raw, Gtk.TreeListRow):
            raw = raw.get_item()
        nfile = None
        if raw is not None:
            try:
                nfile = raw.get_property("file")
            except Exception:
                nfile = raw if isinstance(raw, Nautilus.FileInfo) else None
        if nfile is not None:
            try:
                loc = nfile.get_location()
                if loc is not None:
                    uri = loc.get_uri()
                    if uri:
                        uris.append(uri)
            except Exception:
                pass
        ok, pos = it.next()
    return uris


def _extract_uris_from_gdk_drag(gdk_drag):
    if gdk_drag is None:
        return []
    try:
        provider = gdk_drag.get_content()
        if provider is None:
            return []
        formats = provider.ref_formats()
        for gtype in formats.get_gtypes():
            if gtype == Gdk.FileList.__gtype__:
                val = GObject.Value(Gdk.FileList.__gtype__)
                if provider.get_value(val):
                    flist = val.get_boxed()
                    if flist is not None:
                        return [f.get_uri() for f in flist.get_files() if f is not None]
            elif gtype == Gio.File.__gtype__:
                val = GObject.Value(Gio.File.__gtype__)
                if provider.get_value(val):
                    gfile = val.get_object()
                    if gfile is not None:
                        return [gfile.get_uri()]
    except Exception:
        pass
    return []


# -----------------------------------------------------------------------------
# Shell D-Bus Client + Nautilus Bridge D-Bus Server + Drag Hook
# -----------------------------------------------------------------------------

class _ShellBridgeController:
    def __init__(self):
        self._bus = None
        self._owner_id = 0
        self._reg_id = 0
        self._hooked_windows = weakref.WeakSet()
        self._hooked_drag_sources = weakref.WeakSet()
        self._active_drag = None
        self._poll_id = 0

        GLib.idle_add(self._init_in_app)

    def _init_in_app(self):
        self._setup_dbus_server()
        app = Gtk.Application.get_default()
        if app is not None:
            for win in app.get_windows():
                self._attach_window(win)
            app.connect("window-added", lambda _app, w: self._attach_window(w))
        return GLib.SOURCE_REMOVE

    def _setup_dbus_server(self):
        try:
            self._bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            node_info = Gio.DBusNodeInfo.new_for_xml(NAUTILUS_BRIDGE_XML)
            iface_info = node_info.interfaces[0]
            self._reg_id = self._bus.register_object(
                NAUTILUS_OBJECT_PATH,
                iface_info,
                self._on_method_call,
                None,
                None,
            )
            self._owner_id = Gio.bus_own_name_on_connection(
                self._bus,
                NAUTILUS_BUS_NAME,
                Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT | Gio.BusNameOwnerFlags.REPLACE,
                None,
                None,
            )
        except Exception as e:
            print(f"[GStacks-Nautilus] D-Bus server setup failed: {e}")

    def _on_method_call(
        self, _conn, _sender, _obj_path, _iface, method_name, _params, invocation
    ):
        if method_name == "GetOpenWindows":
            pairs = []
            app = Gtk.Application.get_default()
            if app is not None:
                for win in app.get_windows():
                    if _type_name(win) != "NautilusWindow":
                        continue
                    slot = _active_slot_of(win)
                    uri = _slot_location_uri(slot)
                    title = win.get_title() or ""
                    if uri:
                        pairs.append((title, uri))
            invocation.return_value(GLib.Variant("(a(ss))", (pairs,)))
            return
        invocation.return_dbus_error(
            "org.freedesktop.DBus.Error.UnknownMethod",
            f"Unknown method: {method_name}",
        )

    def _attach_window(self, win):
        if win is None or _type_name(win) != "NautilusWindow":
            return
        if win in self._hooked_windows:
            return
        self._hooked_windows.add(win)

        click = Gtk.GestureClick()
        click.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        click.set_button(1)
        click.connect("pressed", self._on_window_pressed, win)
        win.add_controller(click)

    def _on_window_pressed(self, _gesture, _n_press, x, y, win):
        try:
            picked = win.pick(x, y, Gtk.PickFlags.DEFAULT)
        except Exception:
            return

        w = picked
        depth = 0
        while w is not None and depth < 16:
            try:
                ctrls = w.observe_controllers()
                n = ctrls.get_n_items()
                for i in range(n):
                    ctrl = ctrls.get_item(i)
                    if isinstance(ctrl, Gtk.DragSource):
                        self._hook_drag_source(ctrl, win)
            except Exception:
                pass
            if _type_name(w) == "NautilusFilesView":
                break
            w = w.get_parent()
            depth += 1

    def _hook_drag_source(self, source, win):
        if source in self._hooked_drag_sources:
            return
        self._hooked_drag_sources.add(source)

        win_ref = weakref.ref(win)
        source.connect("drag-begin", self._on_drag_begin, win_ref)
        source.connect("drag-cancel", self._on_drag_cancel)
        source.connect("drag-end", self._on_drag_end)

    def _on_drag_begin(self, _source, gdk_drag, win_ref):
        uris = _extract_uris_from_gdk_drag(gdk_drag)
        if not uris:
            win = win_ref()
            if win is not None:
                uris = _extract_selected_uris(_active_slot_of(win))

        if not uris:
            return

        self._stop_poll()
        drag_info = {
            "uris": uris,
            "drag": gdk_drag,
            "completed": False,
            "user_cancelled": False,
        }
        self._active_drag = drag_info

        # Gdk.Drag::cancel has no boolean accumulator, so Nautilus cannot swallow it
        try:
            gdk_drag.connect("cancel", self._on_gdk_drag_cancel, drag_info)
        except Exception:
            pass

        self._poll_id = GLib.timeout_add(POLL_INTERVAL_MS, self._poll_shell_target)

    def _poll_shell_target(self):
        if not self._active_drag or self._bus is None:
            self._poll_id = 0
            return GLib.SOURCE_REMOVE
        try:
            # Pass False for copyMode; Shell reads live Clutter Ctrl modifier accurately
            self._bus.call(
                SHELL_BUS_NAME,
                SHELL_OBJECT_PATH,
                SHELL_INTERFACE,
                "UpdateExternalDrag",
                GLib.Variant("(b)", (False,)),
                GLib.VariantType("(ss)"),
                Gio.DBusCallFlags.NO_AUTO_START,
                150,
                None,
                None,
            )
        except Exception:
            pass
        return GLib.SOURCE_CONTINUE

    def _try_complete_external_drop(self, drag_info):
        if not drag_info or drag_info["completed"] or drag_info["user_cancelled"]:
            return False
        if self._bus is None:
            return False

        drag_info["completed"] = True
        self._stop_poll()
        if self._active_drag is drag_info:
            self._active_drag = None

        try:
            res = self._bus.call_sync(
                SHELL_BUS_NAME,
                SHELL_OBJECT_PATH,
                SHELL_INTERFACE,
                "CompleteExternalDrag",
                GLib.Variant("(asb)", (drag_info["uris"], False)),
                GLib.VariantType("(b)"),
                Gio.DBusCallFlags.NO_AUTO_START,
                600,
                None,
            )
            (handled,) = res.unpack()
            return bool(handled)
        except Exception as e:
            print(f"[GStacks-Nautilus] CompleteExternalDrag error: {e}")
            self._call_end_external_drag()
            return False

    def _on_gdk_drag_cancel(self, _gdk_drag, reason, drag_info):
        if reason == Gdk.DragCancelReason.USER_CANCELLED:
            drag_info["user_cancelled"] = True
            self._stop_poll()
            if self._active_drag is drag_info:
                self._active_drag = None
            self._call_end_external_drag()
            return
        self._try_complete_external_drop(drag_info)

    def _on_drag_cancel(self, _source, _gdk_drag, reason):
        drag_info = self._active_drag
        if reason == Gdk.DragCancelReason.USER_CANCELLED:
            if drag_info:
                drag_info["user_cancelled"] = True
            self._stop_poll()
            self._active_drag = None
            self._call_end_external_drag()
            return False

        if drag_info and not drag_info["completed"]:
            handled = self._try_complete_external_drop(drag_info)
            if handled:
                return True
        return False

    def _on_drag_end(self, _source, _gdk_drag, _delete_data):
        drag_info = self._active_drag
        self._stop_poll()
        self._active_drag = None

        # Fallback: if neither cancel callback ran, still check if released over a Stack
        if drag_info and not drag_info["completed"] and not drag_info["user_cancelled"]:
            self._try_complete_external_drop(drag_info)
            return

        self._call_end_external_drag()

    def _stop_poll(self):
        if self._poll_id:
            GLib.source_remove(self._poll_id)
            self._poll_id = 0

    def _call_end_external_drag(self):
        if self._bus is None:
            return
        try:
            self._bus.call(
                SHELL_BUS_NAME,
                SHELL_OBJECT_PATH,
                SHELL_INTERFACE,
                "EndExternalDrag",
                None,
                None,
                Gio.DBusCallFlags.NO_AUTO_START,
                150,
                None,
                None,
            )
        except Exception:
            pass


_BRIDGE_INSTANCE = None


# -----------------------------------------------------------------------------
# Nautilus MenuProvider: "Send to Stack" & "Pin Folder to GStacks"
# -----------------------------------------------------------------------------

class GStacksNautilusExtension(GObject.GObject, Nautilus.MenuProvider):
    def __init__(self):
        super().__init__()
        global _BRIDGE_INSTANCE
        if _BRIDGE_INSTANCE is None:
            _BRIDGE_INSTANCE = _ShellBridgeController()

    def _make_pin_item(self, folder_path, suffix):
        stacks = load_stacks()
        norm_target = os.path.realpath(folder_path)
        existing_idx = -1
        for i, s in enumerate(stacks):
            p = expand_path(s.get("path", ""))
            if os.path.realpath(p) == norm_target:
                existing_idx = i
                break

        if existing_idx >= 0:
            item = Nautilus.MenuItem(
                name=f"GStacksNautilusExtension::Unpin_{suffix}",
                label="Remove Folder from GStacks",
                tip="Unpin this folder from Dash to Dock Stacks",
            )
            item.connect("activate", self._on_unpin_folder, norm_target)
            return item

        item = Nautilus.MenuItem(
            name=f"GStacksNautilusExtension::Pin_{suffix}",
            label="Pin Folder to GStacks",
            tip="Pin this folder as a macOS-style Stack in Dash to Dock",
        )
        item.connect("activate", self._on_pin_folder, folder_path)
        return item

    def _on_pin_folder(self, _menu_item, folder_path):
        stacks = load_stacks()
        stack_id = generate_stack_id(folder_path, stacks)
        stacks.append({
            "id": stack_id,
            "path": compact_path(folder_path),
            "label": "",
            "viewMode": "auto",
            "displayAs": "stack",
            "sortBy": "date-modified",
            "sortDescending": True,
            "showHidden": False,
            "maxItems": 40,
            "fanMaxItems": 8,
            "customIcon": "",
            "showBadge": False,
        })
        save_stacks(stacks)

    def _on_unpin_folder(self, _menu_item, norm_target):
        stacks = load_stacks()
        filtered = [
            s for s in stacks
            if os.path.realpath(expand_path(s.get("path", ""))) != norm_target
        ]
        save_stacks(filtered)

    def _on_send_to_stack(self, _menu_item, uris, target_path, copy_mode):
        transfer_uris_to_dir(uris, target_path, copy=copy_mode)

    def get_file_items(self, files):
        if not files:
            return []

        uris = []
        for f in files:
            if f.get_uri_scheme() != "file":
                return []
            uri = f.get_uri()
            if not uri:
                return []
            uris.append(uri)

        items = []
        stacks = load_stacks()

        if stacks:
            parent_item = Nautilus.MenuItem(
                name="GStacksNautilusExtension::SendToStack",
                label="Send to Stack",
                tip="Move or copy selected items to a pinned GStack folder",
            )
            submenu = Nautilus.Menu()
            parent_item.set_submenu(submenu)

            for stack in stacks:
                sid = stack.get("id", "stack")
                slabel = get_stack_label(stack)
                spath = expand_path(stack.get("path", ""))

                move_item = Nautilus.MenuItem(
                    name=f"GStacksNautilusExtension::Move_{sid}",
                    label=f"Move to {slabel}",
                    tip=f"Move selection to {spath}",
                )
                move_item.connect("activate", self._on_send_to_stack, uris, spath, False)
                submenu.append_item(move_item)

                copy_item = Nautilus.MenuItem(
                    name=f"GStacksNautilusExtension::Copy_{sid}",
                    label=f"Copy to {slabel}",
                    tip=f"Copy selection to {spath}",
                )
                copy_item.connect("activate", self._on_send_to_stack, uris, spath, True)
                submenu.append_item(copy_item)

            items.append(parent_item)

        if len(files) == 1 and files[0].is_directory():
            gfile = files[0].get_location()
            folder_path = gfile.get_path() if gfile is not None else None
            if folder_path:
                items.append(self._make_pin_item(folder_path, "Dir"))

        return items

    def get_background_items(self, current_folder):
        if current_folder is None or current_folder.get_uri_scheme() != "file":
            return []
        gfile = current_folder.get_location()
        folder_path = gfile.get_path() if gfile is not None else None
        if not folder_path:
            return []
        return [self._make_pin_item(folder_path, "Bg")]
