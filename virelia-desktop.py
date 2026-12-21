#!/usr/bin/env python3
"""Native frameless GTK3 + WebKit2 Desktop App shell for Virelia.

Eliminates Chrome's external titlebar/three-dot chrome so Virelia renders
edge-to-edge like Claude Desktop with integrated deep-purple window controls,
Wayland/X11 native window drag & edge resizing, persistent storage, and the
official Virelia dock/Alt+Tab icon.

Notifications: the web app shows a Notification for a finished, failed or
approval-needed turn while the window is not focused. WebKit hands each one
to `show-notification`, which this shell turns into a desktop notification
(libnotify through GObject introspection, else `notify-send`, else WebKit's
own handler); clicking it focuses the window and opens the chat. Only the
server's own origin is granted the notifications permission.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("WebKit2", "4.1")

from gi.repository import Gdk, GLib, Gtk, WebKit2  # noqa: E402

RESIZE_EDGE = 6
RESIZE_CORNER = 14


def _pick_edge(x: float, y: float, w: int, h: int) -> Gdk.WindowEdge | None:
    left = x <= RESIZE_EDGE
    right = x >= w - RESIZE_EDGE
    top = y <= RESIZE_EDGE
    bottom = y >= h - RESIZE_EDGE
    if (x <= RESIZE_CORNER and top) or (left and y <= RESIZE_CORNER):
        return Gdk.WindowEdge.NORTH_WEST
    if (x >= w - RESIZE_CORNER and top) or (right and y <= RESIZE_CORNER):
        return Gdk.WindowEdge.NORTH_EAST
    if (x <= RESIZE_CORNER and bottom) or (left and y >= h - RESIZE_CORNER):
        return Gdk.WindowEdge.SOUTH_WEST
    if (x >= w - RESIZE_CORNER and bottom) or (right and y >= h - RESIZE_CORNER):
        return Gdk.WindowEdge.SOUTH_EAST
    if top:
        return Gdk.WindowEdge.NORTH
    if bottom:
        return Gdk.WindowEdge.SOUTH
    if left:
        return Gdk.WindowEdge.WEST
    if right:
        return Gdk.WindowEdge.EAST
    return None


class VireliaWindow(Gtk.Window):
    def __init__(self, url: str, data_dir: Path, icon_path: Path):
        super().__init__(title="Virelia")
        self.set_wmclass("virelia", "Virelia")
        self.set_role("virelia-main")
        self.set_decorated(False)
        self.set_default_size(1340, 860)
        self.set_size_request(760, 520)
        self.set_position(Gtk.WindowPosition.CENTER)

        if icon_path.is_file():
            try:
                self.set_icon_from_file(str(icon_path))
            except Exception:
                pass

        self.in_drag_zone = False
        self.is_maximized_state = False

        # Dark-purple native frame (zero white flash, crisp 1px edge when windowed)
        css = Gtk.CssProvider()
        css.load_from_data(
            b"""
            window {
                background-color: #0e0b13;
            }
            .virelia-frame {
                background-color: #0e0b13;
                border: 1px solid #2b2238;
            }
            .virelia-frame.maximized {
                border: none;
            }
            """
        )
        Gtk.StyleContext.add_provider_for_screen(
            Gdk.Screen.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )

        # Persistent WebKit storage inside Virelia's data directory
        wk_dir = data_dir / "webkit-data"
        wk_dir.mkdir(parents=True, exist_ok=True)
        data_mgr = WebKit2.WebsiteDataManager(
            base_data_directory=str(wk_dir / "data"),
            base_cache_directory=str(wk_dir / "cache"),
        )
        context = WebKit2.WebContext.new_with_website_data_manager(data_mgr)
        # Notifications: granted up front for the server's origin only.
        context.connect(
            "initialize-notification-permissions", self._on_init_notification_permissions
        )
        self.icon_path = icon_path
        self._shown = {}  # tag -> live desktop notification (replaced by the same tag)
        cookie_mgr = context.get_cookie_manager()
        cookie_mgr.set_persistent_storage(
            str(wk_dir / "cookies.sqlite"), WebKit2.CookiePersistentStorage.SQLITE
        )

        ucm = WebKit2.UserContentManager()
        ucm.register_script_message_handler("vireliaWin")
        ucm.connect("script-message-received::vireliaWin", self._on_js_message)

        # Inject desktop-app flag before any page scripts run
        init_script = WebKit2.UserScript(
            "window.__VIRELIA_DESKTOP__ = true; document.documentElement.classList.add('is-desktop-app');",
            WebKit2.UserContentInjectedFrames.TOP_FRAME,
            WebKit2.UserScriptInjectionTime.START,
            None,
            None,
        )
        ucm.add_script(init_script)

        self.webview = WebKit2.WebView(
            web_context=context, user_content_manager=ucm
        )
        settings = self.webview.get_settings()
        settings.set_enable_developer_extras(True)
        settings.set_enable_smooth_scrolling(True)
        settings.set_enable_javascript(True)
        settings.set_javascript_can_access_clipboard(True)
        settings.set_enable_webgl(True)
        settings.set_enable_media_stream(True)
        settings.set_hardware_acceleration_policy(
            WebKit2.HardwareAccelerationPolicy.ON_DEMAND
        )

        bg = Gdk.RGBA()
        bg.parse("#0e0b13")
        self.webview.set_background_color(bg)

        self.webview.connect("decide-policy", self._on_decide_policy)
        self.webview.connect("permission-request", self._on_permission_request)
        self.webview.connect("show-notification", self._on_show_notification)
        self.webview.connect("create", self._on_create_popup)
        self.webview.connect("button-press-event", self._on_button_press)
        self.webview.connect("motion-notify-event", self._on_motion_notify)
        self.connect("window-state-event", self._on_window_state)
        self.connect("key-press-event", self._on_key_press)
        self.connect("destroy", Gtk.main_quit)

        self.frame = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.frame.get_style_context().add_class("virelia-frame")
        self.frame.pack_start(self.webview, True, True, 0)
        self.add(self.frame)

        self.webview.load_uri(url)

    # ---- notifications
    def _on_init_notification_permissions(self, context):
        origin = app_origin_uri()
        try:
            context.initialize_notification_permissions(
                [WebKit2.SecurityOrigin.new_for_uri(origin)], []
            )
        except Exception:
            pass

    def _on_permission_request(self, webview, request):
        if isinstance(request, WebKit2.NotificationPermissionRequest):
            if should_grant_notifications(webview.get_uri() or ""):
                request.allow()
            else:
                request.deny()
            return True
        return False

    def _on_show_notification(self, webview, notification):
        if not is_app_origin(webview.get_uri() or ""):
            return True  # swallowed: only the app's own page may notify
        title = clean_notification_text(notification.get_title(), NOTIFY_TITLE_MAX) or "Virelia"
        body = clean_notification_text(notification.get_body(), NOTIFY_BODY_MAX)
        try:
            tag = notification.get_tag() or ""
        except Exception:
            tag = ""

        def on_click(*_args):
            try:
                notification.clicked()
            except Exception:
                pass
            self.present()

        return self._desktop_notify(title, body, tag, on_click)

    def _desktop_notify(self, title: str, body: str, tag: str, on_click) -> bool:
        notify = _libnotify()
        if notify is not None:
            try:
                old = self._shown.pop(tag, None) if tag else None
                if old is not None:
                    try:
                        old.close()
                    except Exception:
                        pass
                n = notify.Notification.new(title, body, str(self.icon_path))
                n.set_urgency(
                    notify.Urgency.CRITICAL
                    if urgency_for_tag(tag) == "critical"
                    else notify.Urgency.NORMAL
                )
                n.add_action("default", "Open", on_click)
                n.show()
                if tag:
                    self._shown[tag] = n
                return True
            except Exception:
                pass
        if shutil.which("notify-send"):
            try:
                subprocess.Popen(
                    notify_send_argv(title, body, tag, str(self.icon_path)),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                return True
            except OSError:
                pass
        return False  # WebKit's own handler shows it

    def _on_js_message(self, _ucm, js_result):
        try:
            raw = js_result.get_js_value().to_json(0)
            msg = json.loads(raw) if raw else {}
        except Exception:
            return
        action = msg.get("action")
        if action == "drag_zone":
            self.in_drag_zone = bool(msg.get("value"))
        elif action == "minimize":
            self.iconify()
        elif action == "maximize":
            if self.is_maximized_state:
                self.unmaximize()
            else:
                self.maximize()
        elif action == "close":
            self.close()

    def _on_window_state(self, _widget, event):
        maximized = bool(event.new_window_state & Gdk.WindowState.MAXIMIZED)
        if maximized != self.is_maximized_state:
            self.is_maximized_state = maximized
            ctx = self.frame.get_style_context()
            if maximized:
                ctx.add_class("maximized")
            else:
                ctx.remove_class("maximized")
            js = f"document.documentElement.classList.toggle('is-maximized', {'true' if maximized else 'false'});"
            self.webview.run_javascript(js, None, None, None)
        return False

    def _on_motion_notify(self, _widget, event):
        if self.is_maximized_state:
            return False
        alloc = self.get_allocation()
        edge = _pick_edge(event.x, event.y, alloc.width, alloc.height)
        gdk_win = self.get_window()
        if gdk_win is None:
            return False
        cursor_map = {
            Gdk.WindowEdge.NORTH: "n-resize",
            Gdk.WindowEdge.SOUTH: "s-resize",
            Gdk.WindowEdge.WEST: "w-resize",
            Gdk.WindowEdge.EAST: "e-resize",
            Gdk.WindowEdge.NORTH_WEST: "nw-resize",
            Gdk.WindowEdge.NORTH_EAST: "ne-resize",
            Gdk.WindowEdge.SOUTH_WEST: "sw-resize",
            Gdk.WindowEdge.SOUTH_EAST: "se-resize",
        }
        if edge is not None:
            cur = Gdk.Cursor.new_from_name(gdk_win.get_display(), cursor_map[edge])
            gdk_win.set_cursor(cur)
        else:
            gdk_win.set_cursor(None)
        return False

    def _on_button_press(self, _widget, event):
        if event.button != 1:
            return False
        alloc = self.get_allocation()
        if not self.is_maximized_state:
            edge = _pick_edge(event.x, event.y, alloc.width, alloc.height)
            if edge is not None:
                self.begin_resize_drag(
                    edge, event.button, int(event.x_root), int(event.y_root), event.time
                )
                return True
        if self.in_drag_zone:
            if event.type == Gdk.EventType._2BUTTON_PRESS:
                if self.is_maximized_state:
                    self.unmaximize()
                else:
                    self.maximize()
                return True
            if event.type == Gdk.EventType.BUTTON_PRESS:
                self.begin_move_drag(
                    event.button, int(event.x_root), int(event.y_root), event.time
                )
                return True
        return False

    def _on_key_press(self, _widget, event):
        ctrl = bool(event.state & Gdk.ModifierType.CONTROL_MASK)
        shift = bool(event.state & Gdk.ModifierType.SHIFT_MASK)
        key = Gdk.keyval_name(event.keyval) or ""
        if ctrl and shift and key.lower() == "i":
            self.webview.get_inspector().show()
            return True
        if ctrl and key.lower() == "r":
            self.webview.reload_bypass_cache() if shift else self.webview.reload()
            return True
        if ctrl and key in ("plus", "equal"):
            self.webview.set_zoom_level(min(2.0, self.webview.get_zoom_level() + 0.1))
            return True
        if ctrl and key == "minus":
            self.webview.set_zoom_level(max(0.6, self.webview.get_zoom_level() - 0.1))
            return True
        if ctrl and key == "0":
            self.webview.set_zoom_level(1.0)
            return True
        if key == "F11":
            if self.get_window() and (
                self.get_window().get_state() & Gdk.WindowState.FULLSCREEN
            ):
                self.unfullscreen()
            else:
                self.fullscreen()
            return True
        return False

    def _open_external(self, uri: str):
        if uri.startswith(("http://", "https://", "mailto:")):
            subprocess.Popen(
                ["xdg-open", uri],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )

    def _on_create_popup(self, _webview, nav_action):
        uri = nav_action.get_request().get_uri() or ""
        if uri and not is_app_origin(uri):
            self._open_external(uri)
        return None

    def _on_decide_policy(self, _webview, decision, decision_type):
        if decision_type == WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION:
            uri = decision.get_navigation_action().get_request().get_uri() or ""
            if uri and not is_app_origin(uri):
                self._open_external(uri)
                decision.ignore()
                return True
        if decision_type == WebKit2.PolicyDecisionType.NAVIGATION_ACTION:
            action = decision.get_navigation_action()
            uri = action.get_request().get_uri() or ""
            # A clicked link to another site opens in the browser instead of
            # replacing the app (which holds the session) in this window.
            if (
                action.get_navigation_type() == WebKit2.NavigationType.LINK_CLICKED
                and uri.startswith(("http://", "https://"))
                and not is_app_origin(uri)
            ):
                self._open_external(uri)
                decision.ignore()
                return True
        return False


APP_ORIGIN = ("http", "127.0.0.1", 8788)


def origin_of(uri: str):
    """(scheme, host, port) of an http(s) URL, or None."""
    try:
        u = urlsplit(uri)
        if u.scheme not in ("http", "https") or not u.hostname:
            return None
        return (u.scheme, u.hostname, u.port or (443 if u.scheme == "https" else 80))
    except ValueError:
        return None


def set_app_origin(uri: str) -> None:
    """The app origin is the server the window was opened on."""
    global APP_ORIGIN
    o = origin_of(uri)
    if o is not None:
        APP_ORIGIN = o


def app_origin_uri() -> str:
    scheme, host, port = APP_ORIGIN
    h = f"[{host}]" if ":" in host else host
    return f"{scheme}://{h}:{port}"


def is_app_origin(uri: str) -> bool:
    """Exact scheme/host/port match (a prefix check let http://127.0.0.1:8788.evil through)."""
    try:
        u = urlsplit(uri)
        port = u.port or (443 if u.scheme == "https" else 80)
        return (u.scheme, u.hostname, port) == APP_ORIGIN
    except ValueError:
        return False


NOTIFY_TITLE_MAX = 80
NOTIFY_BODY_MAX = 160


def clean_notification_text(text, limit: int) -> str:
    """One line of printable text, cut to `limit` characters."""
    s = "".join(ch if ch.isprintable() else " " for ch in str(text or ""))
    s = " ".join(s.split())
    return s if len(s) <= limit else s[: limit - 1].rstrip() + "\u2026"


def urgency_for_tag(tag: str) -> str:
    """Approvals wait for the user; everything else is a normal notification."""
    return "critical" if str(tag or "").endswith("-approval") else "normal"


def should_grant_notifications(page_uri: str) -> bool:
    return is_app_origin(page_uri)


def notify_send_argv(title: str, body: str, tag: str, icon: str) -> list:
    argv = [
        "notify-send",
        "--app-name=Virelia",
        f"--icon={icon}",
        f"--urgency={urgency_for_tag(tag)}",
    ]
    if tag:
        # Replaces the previous notification for the same chat/event on
        # servers that support it (GNOME, dunst, mako ignore unknown hints).
        argv.append(f"--hint=string:x-canonical-private-synchronous:{clean_notification_text(tag, 80)}")
    argv += ["--", title, body]
    return argv


def _libnotify():
    try:
        gi.require_version("Notify", "0.7")
        from gi.repository import Notify  # noqa: E402

        if not Notify.is_initted():
            Notify.init("Virelia")
        return Notify
    except (ImportError, ValueError, AttributeError):
        return None


def main() -> int:
    if len(sys.argv) < 3:
        print("Usage: virelia-desktop.py <url|-> <data_dir>", file=sys.stderr)
        return 2
    # "-" reads the one-time sign-in link from stdin so it stays out of argv.
    url = sys.stdin.readline().strip() if sys.argv[1] == "-" else sys.argv[1]
    set_app_origin(url)
    data_dir = Path(sys.argv[2]).expanduser()
    here = Path(__file__).resolve().parent
    icon_path = here / "webapp" / "icon-512.png"

    # Match virelia.desktop StartupWMClass=virelia on Wayland and X11
    GLib.set_prgname("virelia")
    GLib.set_application_name("Virelia")

    # Prefer GTK dark theme so file dialogs / scrollbars match Virelia
    gtk_settings = Gtk.Settings.get_default()
    if gtk_settings is not None:
        gtk_settings.set_property("gtk-application-prefer-dark-theme", True)

    win = VireliaWindow(url, data_dir, icon_path)
    win.show_all()
    Gtk.main()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
