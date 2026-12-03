#!/usr/bin/env bash
# Build the zip for extensions.gnome.org: dist/<uuid>.shell-extension.zip
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC=$(echo "$ROOT"/extension/*/)
UUID=$(basename "$SRC")
mkdir -p "$ROOT/dist"
gnome-extensions pack "$SRC" --force --out-dir="$ROOT/dist" \
    --extra-source=lib --extra-source=images --extra-source="$ROOT/LICENSE"
ZIP="$ROOT/dist/$UUID.shell-extension.zip"
# GNOME 44+ compiles schemas itself when installing from extensions.gnome.org.
python3 -I - "$ZIP" <<'PY'
import sys, zipfile
path = sys.argv[1]
with zipfile.ZipFile(path) as z:
    items = [(i, z.read(i)) for i in z.infolist() if i.filename != "schemas/gschemas.compiled"]
with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
    for info, data in items:
        z.writestr(info, data)
PY
echo "$ZIP"
unzip -l "$ZIP"
