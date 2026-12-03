#!/usr/bin/env -S gjs -m
// Exercise the extension's BLE code outside GNOME Shell.
//
//   gjs -m tools/read-station.js scan
//   gjs -m tools/read-station.js read [ADDRESS MODEL] [--polls N] [--interval S] [--keep]
//   gjs -m tools/read-station.js set ADDRESS MODEL ac|dc on|off

import GLib from 'gi://GLib';
import {exit} from 'system';

import {StationMonitor, scanStations} from '../extension/bluetti-monitor@boglab33.github.io/lib/station.js';

const loop = new GLib.MainLoop(null, false);
const args = [...ARGV];
const flag = (name, def) => {
    const i = args.indexOf(name);
    if (i < 0)
        return def;
    const [, value] = args.splice(i, 2);
    return value;
};
const keep = args.includes('--keep');
if (keep)
    args.splice(args.indexOf('--keep'), 1);
const polls = Number(flag('--polls', 3));
const interval = Number(flag('--interval', 3));
const [cmd = 'read', address = '', model = '', output, value] = args;

async function main() {
    if (cmd === 'scan') {
        for (const s of await scanStations(8000))
            print(`${s.address}  ${s.name}  model=${s.model}  encrypted=${s.encrypted}  rssi=${s.rssi}`);
        return;
    }

    let count = 0;
    const t0 = GLib.get_monotonic_time();
    const monitor = new StationMonitor({
        address, model, interval, keepConnected: keep,
        onFound: (a, m) => print(`found ${m} at ${a}`),
        onState: s => {
            const t = ((GLib.get_monotonic_time() - t0) / 1e6).toFixed(1);
            print(`[${t}s] ${JSON.stringify(s)}`);
            if (s.connected)
                count++;
        },
    });

    if (cmd === 'set') {
        const ok = await monitor.setOutput(output, value === 'on');
        print(`setOutput(${output}, ${value}) -> ${ok}`);
        await monitor.stop();
        return;
    }

    monitor.start();
    while (count < polls && monitor.state.error !== 'fatal')
        await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => r() ?? false));
    await monitor.stop();
}

let status = 0;
main().catch(e => {
    printerr(`error: ${e.message ?? e}`);
    status = 1;
}).finally(() => loop.quit());
loop.run();
exit(status);
