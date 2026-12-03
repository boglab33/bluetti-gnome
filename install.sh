#!/usr/bin/env bash
# Install the Bluetti Monitor GNOME Shell extension from this checkout.
#
#   ./install.sh                 extension only (talks to the power station over Bluetooth)
#   ./install.sh --with-daemon   also the bluetti-monitor daemon (only needed for encrypted models)
#   ./install.sh --uninstall     remove extension and daemon (keeps settings and daemon config)
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="bluetti-monitor@boglab33.github.io"
OLD_UUIDS=("bluetti-monitor@local") # earlier names, removed on install
EXT_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"
LIB="$HOME/.local/lib/bluetti-monitor"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/bluetti-monitor"

# Adds/removes the UUID in org.gnome.shell enabled-extensions directly, which also
# works before the running shell has noticed a newly installed extension.
set_enabled() {
    python3 -I - "$UUID" "$1" "${OLD_UUIDS[@]}" <<'EOF'
import ast, subprocess, sys
uuid, enable, old = sys.argv[1], sys.argv[2] == "1", set(sys.argv[3:])
def get(key):
    out = subprocess.check_output(["gsettings", "get", "org.gnome.shell", key], text=True).strip()
    return list(ast.literal_eval(out.removeprefix("@as ")))
def put(key, value):
    subprocess.check_call(["gsettings", "set", "org.gnome.shell", key, str(value)])
drop = old | {uuid}
put("enabled-extensions", [u for u in get("enabled-extensions") if u not in drop] + ([uuid] if enable else []))
put("disabled-extensions", [u for u in get("disabled-extensions") if u not in drop])
EOF
}

remove_daemon() {
    systemctl --user disable --now bluetti-monitor.service 2>/dev/null || true
    rm -rf "$LIB" "$UNIT_DIR/bluetti-monitor.service"
    systemctl --user daemon-reload
}

case "${1:-}" in
--uninstall)
    set_enabled 0
    rm -rf "$EXT_DIR"
    for old in "${OLD_UUIDS[@]}"; do
        rm -rf "$(dirname "$EXT_DIR")/${old:?}"
    done
    remove_daemon
    echo "Uninstalled. Daemon config (if any) kept in $CFG_DIR"
    exit 0
    ;;
--with-daemon | "") ;;
*)
    sed -n '2,7p' "$0"
    exit 2
    ;;
esac

echo "==> extension -> $EXT_DIR"
for old in "${OLD_UUIDS[@]}"; do
    rm -rf "$(dirname "$EXT_DIR")/${old:?}"
done
rm -rf "$EXT_DIR"
mkdir -p "$EXT_DIR"
cp -r "$SRC/extension/$UUID/." "$EXT_DIR/"
glib-compile-schemas "$EXT_DIR/schemas"
set_enabled 1

if [[ "${1:-}" == "--with-daemon" ]]; then
    echo "==> daemon -> $LIB"
    mkdir -p "$LIB"
    [[ -x "$LIB/venv/bin/python" ]] || python3 -m venv "$LIB/venv"
    "$LIB/venv/bin/pip" install -q --upgrade pip
    "$LIB/venv/bin/pip" install -q -r "$SRC/daemon/requirements.txt"
    install -m 0755 "$SRC/daemon/bluetti_monitor.py" "$LIB/bluetti_monitor.py"
    if [[ ! -f "$CFG_DIR/config.toml" ]]; then
        mkdir -p "$CFG_DIR"
        cp "$SRC/config.example.toml" "$CFG_DIR/config.toml"
        echo "    edit $CFG_DIR/config.toml (address, model, encryption = true)"
    fi
    mkdir -p "$UNIT_DIR"
    install -m 0644 "$SRC/daemon/bluetti-monitor.service" "$UNIT_DIR/bluetti-monitor.service"
    systemctl --user daemon-reload
    systemctl --user reenable bluetti-monitor.service >/dev/null 2>&1
    systemctl --user restart bluetti-monitor.service
    gsettings --schemadir "$EXT_DIR/schemas" set org.gnome.shell.extensions.bluetti-monitor backend daemon
fi

cat <<EOF

Done. On Wayland GNOME loads newly installed or updated extensions at login:
log out and back in. Settings: gnome-extensions prefs $UUID
EOF
