# <img src="docs/icon.png" width="40" align="top"> Bluetti Monitor for GNOME

[Install from extensions.gnome.org](https://extensions.gnome.org/extension/12147/bluetti-monitor/) (in review) · [Download the zip](https://github.com/boglab33/bluetti-gnome/releases/latest)

A GNOME Shell top-bar indicator for a Bluetti power station. It talks to the station directly over
Bluetooth LE, through BlueZ. No cloud, no account, no extra services.

![Menu with the power-flow diagram and history chart](docs/screenshot.png)

- **Top bar**: battery icon, `90%  +1797 −546 W` (total input / total output).
- **Menu**: a photo of the station, an animated power-flow diagram (solar/DC and grid in, the
  battery ring with time to full/empty, DC/USB and AC out; dots run faster with more power), a
  history chart of input, output and battery level (15 min / 1 h / 24 h, hover for values),
  AC mode, and AC and DC/USB output switches. USB ports have no switch of their own; they follow
  DC. Turning an output off asks for confirmation first.
- **History**: every reading for the last hour and one-minute averages for 24 hours, kept in
  `~/.cache/bluetti-monitor/history.json`. It only grows while the extension is running.
- **Picture**: a built-in illustration of the model type (`images/`). In the settings you can
  turn on the official product photo, downloaded once from BLUETTI's web shop and cached in
  `~/.cache/bluetti-monitor` (it is BLUETTI's image, so it is not shipped with the extension),
  or pick your own picture.
- **Settings**: pick the station from a Bluetooth scan (otherwise the first one found is used),
  update interval (default 3 s), stay connected or connect per reading, power in the top bar on/off.

Tested with an **AC200PL** on GNOME 51. Register maps for all 29 models in
[bluetti-bt-lib](https://pypi.org/project/bluetti-bt-lib/) are included. Models whose firmware
encrypts BLE (some V2 models such as AC180 or AC70) need the optional daemon, see below.
Unofficial, not affiliated with BLUETTI.

## Install

```bash
./install.sh
```

Then log out and back in: on Wayland, GNOME only loads new or updated extensions at login.
Settings: `gnome-extensions prefs bluetti-monitor@boglab33.github.io`. Uninstall: `./install.sh --uninstall`.

## Release

```bash
tools/pack.sh   # dist/<uuid>.shell-extension.zip for extensions.gnome.org
```

## How it works

```
extension/bluetti-monitor@boglab33.github.io/
  extension.js     indicator and menu
  prefs.js         settings window (scan, interval, ...)
  lib/bluez.js     async BlueZ D-Bus: discovery, GATT connect, notify, write
  lib/protocol.js  Modbus framing (CRC16), register grouping, field parsing
  lib/devices.js   register maps, generated from bluetti-bt-lib (tools/gen_devices.py)
  lib/station.js   polling loop, state, output switching
  lib/flow.js      animated power-flow diagram (Cairo)
  lib/chart.js     history chart (Cairo)
  lib/history.js   history store, saved to ~/.cache
  lib/daemon.js    optional backend: reads the bluetti-monitor daemon over D-Bus
```

Each reading is three Modbus "read registers" requests over the station's GATT service `ff00`.
The station accepts **one BLE connection at a time**. With *Stay connected* on (the default), the
BLUETTI phone app cannot connect. Turn it off, or raise the interval, if you need the app.

Try the BLE code outside GNOME Shell:

```bash
gjs -m tools/read-station.js scan
gjs -m tools/read-station.js read --polls 3
```

Regenerate the register maps after upgrading bluetti-bt-lib:

```bash
python3 -m venv .venv && .venv/bin/pip install bluetti-bt-lib
.venv/bin/python tools/gen_devices.py
```

## Optional daemon (encrypted models)

`daemon/bluetti_monitor.py` is a small Python service (bluetti-bt-lib). It handles the
BLE encryption handshake and publishes the same data on the session bus as
`io.github.BluettiMonitor`.

```bash
./install.sh --with-daemon
```

Then edit `~/.config/bluetti-monitor/config.toml` and set the extension's *Data source* to
*bluetti-monitor daemon*. The install script does that for you. Writes (output switches) are not
supported on encrypted models yet.
