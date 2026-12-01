#!/usr/bin/python3
"""Linux desktop entry for the local FastHarness service."""

import http.client
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
from urllib.parse import quote

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("AyatanaAppIndicator3", "0.1")
from gi.repository import AyatanaAppIndicator3 as AppIndicator, Gio, GLib, Gtk


APPLICATION_ID = "io.fastrd.FastHarness"
SERVICE = "fastrd-fastharness-local.service"
ROOT = Path(__file__).resolve().parents[2]
DATA = Path(os.environ.get("FASTHARNESS_DATA") or Path.home() / ".fastharness").expanduser()


class Tray(Gtk.Application):
    def __init__(self):
        super().__init__(application_id=APPLICATION_ID, flags=Gio.ApplicationFlags.HANDLES_COMMAND_LINE)
        self.port = int(os.environ.get("FASTHARNESS_PORT", "4780"))
        self.pending_open = False
        self.starting = None
        self.connect("startup", self.setup)
        self.connect("command-line", self.command)

    def setup(self, _app):
        self.hold()
        self.indicator = AppIndicator.Indicator.new(
            APPLICATION_ID, str(ROOT / "apps/client/icon.svg"), AppIndicator.IndicatorCategory.APPLICATION_STATUS,
        )
        self.indicator.set_title("FastHarness")
        self.menu = Gtk.Menu()
        self.status = self.item("正在检查本机服务…")
        self.status.set_sensitive(False)
        open_item = self.item("打开配置", self.open_settings)
        self.start_item = self.item("启动本机服务", self.start_service)
        self.menu.append(Gtk.SeparatorMenuItem())
        self.item("退出托盘", self.quit)
        self.item("停止本机服务并退出", self.stop_service)
        self.menu.show_all()
        self.indicator.set_menu(self.menu)
        self.indicator.set_secondary_activate_target(open_item)
        self.indicator.set_status(AppIndicator.IndicatorStatus.ACTIVE)
        GLib.timeout_add_seconds(2, self.poll)

    def item(self, label, action=None):
        item = Gtk.MenuItem.new_with_label(label)
        if action:
            item.connect("activate", lambda _item: action())
        self.menu.append(item)
        return item

    def command(self, _app, command_line):
        arguments = command_line.get_arguments()[1:]
        if arguments not in ([], ["background"]):
            return 2
        self.start_service()
        if not arguments:
            self.open_settings()
        return 0

    def ready(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=0.3)
        try:
            connection.request("GET", "/healthz")
            response = connection.getresponse()
            if response.status != 200:
                return False
            body = json.loads(response.read(4096))
            return isinstance(body, dict) and body.get("ok") is True
        except (OSError, http.client.HTTPException, ValueError):
            return False
        finally:
            connection.close()

    def start_service(self):
        if self.ready() or self.starting is not None and self.starting.poll() is None:
            return
        home = Path.home()
        paths = [str(home / ".local/bin"), str(home / ".bun/bin"), str(home / ".npm-global/bin")]
        paths += os.environ.get("PATH", os.defpath).split(os.pathsep)
        service_path = os.pathsep.join(dict.fromkeys(paths))
        bun = shutil.which("bun", path=service_path) or str(home / ".bun/bin/bun")
        if not Path(bun).is_file():
            self.notify("本机找不到 Bun，无法启动 FastHarness。")
            self.pending_open = False
            return
        try:
            self.starting = subprocess.Popen(
                [
                    "systemd-run", "--user", "--collect", f"--unit={SERVICE}",
                    f"--working-directory={ROOT}", "--property=Restart=on-failure",
                    f"--setenv=PATH={service_path}",
                    f"--setenv=FASTHARNESS_DATA={DATA}",
                    f"--setenv=FASTHARNESS_PORT={self.port}",
                    "--setenv=FASTHARNESS_PRINT_LOGIN_LINK=false",
                    bun, "apps/client/main.ts",
                ],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except OSError:
            self.notify("无法通过用户服务启动 FastHarness。")

    def poll(self):
        ready = self.ready()
        starting = self.starting is not None and self.starting.poll() is None
        self.status.set_label("本机服务已就绪" if ready else "正在启动本机服务…" if starting else "本机服务未就绪")
        self.start_item.set_sensitive(not ready and not starting)
        if self.pending_open and ready:
            self.pending_open = False
            self.launch_settings()
        return GLib.SOURCE_CONTINUE

    def open_settings(self):
        if self.ready():
            self.launch_settings()
        else:
            self.pending_open = True
            self.start_service()

    def launch_settings(self):
        address = f"http://127.0.0.1:{self.port}/?settings=1"
        try:
            fd = os.open(DATA / "client-token", os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, encoding="utf8") as credential:
                metadata = os.fstat(credential.fileno())
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
                    raise OSError("Invalid local credential permissions")
                token = credential.read(256).strip()
            if token:
                address += f"#token={quote(token, safe='')}"
        except (OSError, UnicodeError):
            pass
        try:
            Gio.AppInfo.launch_default_for_uri(address, None)
        except GLib.Error:
            self.notify("无法打开 FastHarness 配置页。")

    def stop_service(self):
        subprocess.Popen(["systemctl", "--user", "stop", SERVICE])
        self.quit()

    def notify(self, message):
        notification = Gio.Notification.new("FastHarness")
        notification.set_body(message)
        self.send_notification("service", notification)


if __name__ == "__main__":
    sys.exit(Tray().run(sys.argv))
