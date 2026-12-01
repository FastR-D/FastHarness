#!/usr/bin/python3
"""Install the Linux desktop launcher and enable sign-in startup for this user."""

import os
from pathlib import Path

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("AyatanaAppIndicator3", "0.1")

APP_ID = "io.fastrd.FastHarness"
ROOT = Path(__file__).resolve().parents[1]
DATA = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")


def desktop_argument(value):
    quoted = "".join(f"\\{char}" if char in '\\"$`' else char for char in str(value))
    return '"' + quoted.replace("%", "%%").replace("\\", "\\\\") + '"'


def install_entry(directory, command):
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / f"{APP_ID}.desktop"
    destination.write_text(
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=FastHarness\n"
        "Comment=Manage the local FastHarness service\n"
        f"Exec={command}\n"
        f"Icon={APP_ID}\n"
        "Terminal=false\n"
        "Categories=Development;\n",
        encoding="utf-8",
    )
    print(destination)


command = "/usr/bin/python3 " + desktop_argument(ROOT / "apps/client/tray.py")
icons = DATA / "icons/hicolor/scalable/apps"
icons.mkdir(parents=True, exist_ok=True)
(icons / f"{APP_ID}.svg").write_bytes((ROOT / "apps/client/icon.svg").read_bytes())
install_entry(DATA / "applications", command)
install_entry(CONFIG / "autostart", command + " background")
