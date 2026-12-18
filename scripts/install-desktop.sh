#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
ICON_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
APP_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/applications"

mkdir -p "$ICON_ROOT/32x32/apps" "$ICON_ROOT/192x192/apps" "$ICON_ROOT/512x512/apps" "$APP_ROOT"
cp "$HERE/webapp/icon-32.png"  "$ICON_ROOT/32x32/apps/virelia.png"
cp "$HERE/webapp/icon-192.png" "$ICON_ROOT/192x192/apps/virelia.png"
cp "$HERE/webapp/icon-512.png" "$ICON_ROOT/512x512/apps/virelia.png"

chmod +x "$HERE/start-desktop.sh" "$HERE/virelia-desktop.py"

cat >"$APP_ROOT/virelia.desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Virelia
Comment=Claude-style local & cloud AI orchestrator
Exec="$HERE/start-desktop.sh"
Icon=virelia
StartupWMClass=virelia
StartupNotify=true
SingleMainWindow=true
Terminal=false
Categories=Development;Utility;
EOF

gtk-update-icon-cache -f -t "$ICON_ROOT" 2>/dev/null || true
update-desktop-database "$APP_ROOT" 2>/dev/null || true
echo "Installed Virelia Desktop launcher + official icons -> $APP_ROOT/virelia.desktop"
