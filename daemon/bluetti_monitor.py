#!/usr/bin/env python3
"""Bluetti monitor daemon.

Polls a Bluetti power station over Bluetooth LE (via bluetti-bt-lib) and
publishes its state on the D-Bus session bus for the GNOME Shell extension.

D-Bus API (bus name / path / interface: io.github.BluettiMonitor):
    GetState() -> s            current state as JSON
    Refresh()                  poll the device now
    SetOutput(s output, b on) -> b
                               switch "ac" or "dc" output; true if the
                               device confirms the new state
    signal StateChanged(s)     emitted after every poll with the JSON state
"""

import argparse
import asyncio
import json
import logging
import os
import signal
import time
import tomllib
from pathlib import Path

from bleak import BleakScanner
from bleak_retry_connector import BleakClientWithServiceCache, establish_connection
from bluetti_bt_lib import (
    DeviceReader,
    DeviceReaderConfig,
    DeviceWriter,
    build_device,
)
from bluetti_bt_lib.bluetooth.device_writer import DeviceWriterConfig
from dbus_fast import BusType, DBusError, RequestNameReply
from dbus_fast.aio import MessageBus
from dbus_fast.annotations import DBusBool, DBusStr
from dbus_fast.service import ServiceInterface, dbus_method, dbus_signal

BUS_NAME = "io.github.BluettiMonitor"
OBJECT_PATH = "/io/github/BluettiMonitor"

CONFIG_PATH = (
    Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    / "bluetti-monitor"
    / "config.toml"
)

# Usable battery capacity in Wh, used for the rough time-to-full/empty estimate.
CAPACITY_WH = {
    "AC2A": 204,
    "AC60": 403,
    "AC70": 768,
    "AC180": 1152,
    "AC200L": 2048,
    "AC200M": 2048,
    "AC200PL": 2048,
    "AC300": 3072,
    "AC500": 5120,
    "EB3A": 268,
    "EP500": 5100,
}

OUTPUT_FIELDS = {"ac": "ctrl_ac", "dc": "ctrl_dc"}

log = logging.getLogger("bluetti-monitor")


def load_config(path: Path) -> dict:
    with path.open("rb") as f:
        cfg = tomllib.load(f)
    if "address" not in cfg or "model" not in cfg:
        raise SystemExit(f"{path}: 'address' and 'model' are required")
    cfg.setdefault("interval", 5)
    cfg.setdefault("encryption", False)
    return cfg


def _enum_name(value):
    return getattr(value, "name", value)


class Monitor:
    def __init__(self, cfg: dict):
        self.address: str = cfg["address"]
        self.model: str = cfg["model"]
        self.interval: float = float(cfg["interval"])
        self.encryption: bool = bool(cfg["encryption"])
        self.capacity_wh = cfg.get("capacity_wh") or CAPACITY_WH.get(self.model)

        # build_device() expects a full BLE name: model followed by digits.
        self.device = build_device(self.model + "00000000")
        if self.device is None:
            raise SystemExit(f"Unsupported model: {self.model}")

        self.ble_lock = asyncio.Lock()
        self.refresh_event = asyncio.Event()
        self.on_update = lambda state: None
        self.failures = 0
        self.state: dict = {
            "connected": False,
            "error": "starting",
            "updated": None,
            "model": self.model,
            "interval": self.interval,
        }

    # ---- BLE -------------------------------------------------------------

    async def _read(self) -> dict | None:
        reader = DeviceReader(
            self.address,
            self.device,
            asyncio.Future,
            DeviceReaderConfig(timeout=45, use_encryption=self.encryption),
            lock=asyncio.Lock(),
        )
        async with self.ble_lock:
            return await reader.read()

    async def _write(self, field: str, value) -> None:
        async with self.ble_lock:
            ble_device = await BleakScanner.find_device_by_address(
                self.address, timeout=10
            )
            if ble_device is None:
                raise DBusError(f"{BUS_NAME}.Error.NotFound", "Device not found")
            client = await establish_connection(
                BleakClientWithServiceCache,
                ble_device,
                ble_device.name or self.model,
                max_attempts=5,
            )
            writer = DeviceWriter(
                client, self.device, DeviceWriterConfig(), lock=asyncio.Lock()
            )
            await writer.write(field, value)  # disconnects when done

    # ---- state -----------------------------------------------------------

    def _build_state(self, data: dict) -> dict:
        def num(key):
            v = data.get(key)
            return None if v is None else float(v)

        soc = data.get("total_battery_percent")
        ac_in, dc_in = num("ac_input_power"), num("dc_input_power")
        ac_out, dc_out = num("ac_output_power"), num("dc_output_power")

        state = {
            "connected": True,
            "error": None,
            "updated": time.time(),
            "model": data.get("device_type") or self.model,
            "interval": self.interval,
            "soc": soc,
            "ac_in": ac_in,
            "dc_in": dc_in,
            "ac_out": ac_out,
            "dc_out": dc_out,
            "ac_on": data.get("ctrl_ac"),
            "dc_on": data.get("ctrl_dc"),
            "ac_mode": _enum_name(data.get("ac_output_mode")),
            "capacity_wh": self.capacity_wh,
            "eta_minutes": None,
            "eta_kind": None,
        }

        # Same rules as computeEta() in the extension's lib/station.js: small
        # differences are noise or grid passthrough (battery idle); rough guide.
        if soc is not None and self.capacity_wh and None not in (ac_in, ac_out):
            in_w = ac_in + (dc_in or 0)
            net = in_w - (ac_out + (dc_out or 0))
            kind = minutes = None
            if soc >= 100 and in_w > 0:
                kind = "charged"
            elif net > 30 and soc < 100:
                kind, minutes = "full", (100 - soc) / 100 * self.capacity_wh / net * 60
            elif net < -30 and soc > 0:
                kind, minutes = "empty", soc / 100 * self.capacity_wh / -net * 60
            if minutes is not None and minutes > 99 * 60:
                kind = minutes = None
            state["eta_kind"] = kind
            state["eta_minutes"] = None if minutes is None else round(minutes)
        return state

    async def poll_once(self) -> None:
        data = await self._read()
        if data:
            self.failures = 0
            self.state = self._build_state(data)
            log.debug("state: %s", self.state)
        else:
            self.failures += 1
            log.warning("read failed (%d in a row)", self.failures)
            # Keep the last known values; the extension greys them out.
            self.state = {**self.state, "connected": False, "error": "read failed"}
        self.on_update(self.state)

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            started = loop.time()
            try:
                await self.poll_once()
            except Exception:
                log.exception("poll crashed")
            # `interval` is the period between poll starts (a read takes ~4 s).
            # Back off while the device is out of range.
            period = self.interval * min(1 + self.failures, 4)
            delay = max(1.0, period - (loop.time() - started))
            self.refresh_event.clear()
            try:
                await asyncio.wait_for(self.refresh_event.wait(), timeout=delay)
            except TimeoutError:
                pass

    async def set_output(self, output: str, on: bool) -> bool:
        field = OUTPUT_FIELDS.get(output)
        if field is None:
            raise DBusError(f"{BUS_NAME}.Error.InvalidArgs", f"Unknown output {output!r}")
        if self.encryption:
            raise DBusError(
                f"{BUS_NAME}.Error.NotSupported",
                "Writes are not supported on encrypted devices",
            )
        log.info("switching %s output %s", output, "on" if on else "off")
        await self._write(field, on)
        await asyncio.sleep(1.5)
        await self.poll_once()
        return self.state.get(f"{output}_on") is on


class BluettiInterface(ServiceInterface):
    def __init__(self, monitor: Monitor):
        super().__init__(BUS_NAME)
        self.monitor = monitor

    @dbus_method()
    def GetState(self) -> DBusStr:
        return json.dumps(self.monitor.state)

    @dbus_method()
    def Refresh(self) -> None:
        self.monitor.refresh_event.set()

    @dbus_method()
    async def SetOutput(self, output: DBusStr, on: DBusBool) -> DBusBool:
        return await self.monitor.set_output(output, on)

    @dbus_signal()
    def StateChanged(self, state_json: str) -> DBusStr:
        return state_json


async def main_async(cfg: dict) -> None:
    monitor = Monitor(cfg)
    bus = await MessageBus(bus_type=BusType.SESSION).connect()
    iface = BluettiInterface(monitor)
    bus.export(OBJECT_PATH, iface)
    reply = await bus.request_name(BUS_NAME)
    if reply != RequestNameReply.PRIMARY_OWNER:
        raise SystemExit(f"{BUS_NAME} is already owned; is another instance running?")

    monitor.on_update = lambda state: iface.StateChanged(json.dumps(state))
    log.info(
        "monitoring %s at %s every %ss", monitor.model, monitor.address, monitor.interval
    )

    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)

    poller = asyncio.create_task(monitor.run())
    stopped = asyncio.create_task(stop.wait())
    bus_lost = asyncio.create_task(bus.wait_for_disconnect())
    await asyncio.wait({stopped, bus_lost}, return_when=asyncio.FIRST_COMPLETED)
    poller.cancel()
    if not stopped.done():
        # The session bus went away (e.g. logout); exit non-zero so systemd
        # treats it as a failure rather than a clean stop.
        raise SystemExit("lost connection to the session bus")
    bus.disconnect()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("-c", "--config", type=Path, default=CONFIG_PATH)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(levelname)s %(name)s: %(message)s",
    )
    # bluetti-bt-lib logs every failed read as a warning; we log our own.
    logging.getLogger("bluetti_bt_lib").setLevel(
        logging.DEBUG if args.verbose else logging.ERROR
    )

    asyncio.run(main_async(load_config(args.config)))


if __name__ == "__main__":
    main()
