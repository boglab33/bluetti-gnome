// Polls a Bluetti power station directly over BLE and reports its state.
// The state object has the same shape as the bluetti-monitor daemon's JSON.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {BleError, BleLink, discover, listDevices, managedObjects, sleep} from './bluez.js';
import {deviceProfile, isEncrypted, modelFromName, parseField, readCommand, writeCommand} from './protocol.js';

// Usable battery capacity in Wh, for the rough time-to-full/empty estimate.
const CAPACITY_WH = {
    AC2A: 204, AC60: 403, AC60P: 504, AC70: 768, AC70P: 864, AC180: 1152, AC180P: 1440,
    AC200L: 2048, AC200M: 2048, AC200PL: 2048, AC300: 3072, AC500: 5120, EB3A: 268,
    EP500: 5100, EP500P: 5100,
};

export function computeEta(state) {
    const {soc, ac_in: acIn, dc_in: dcIn, ac_out: acOut, dc_out: dcOut, capacity_wh: cap} = state;
    const none = {eta_kind: null, eta_minutes: null};
    if (soc === undefined || !cap || acIn === undefined || acOut === undefined)
        return none;
    const inW = acIn + (dcIn ?? 0);
    const net = inW - acOut - (dcOut ?? 0);
    if (soc >= 100 && inW > 0)
        return {eta_kind: 'charged', eta_minutes: null};
    // Small differences are measurement noise or grid passthrough, where the
    // grid feeds the load and the battery is idle. Ignores inverter losses
    // and charge tapering, so it is only a rough guide.
    let minutes = null, kind = null;
    if (net > 30 && soc < 100)
        [kind, minutes] = ['full', (100 - soc) / 100 * cap / net * 60];
    else if (net < -30 && soc > 0)
        [kind, minutes] = ['empty', soc / 100 * cap / -net * 60];
    if (kind === null || minutes > 99 * 60)
        return none;
    return {eta_kind: kind, eta_minutes: Math.round(minutes)};
}

// Finds Bluetti power stations nearby. Resolves with
// [{address, name, model, encrypted, rssi}] sorted by signal strength.
export async function scanStations(ms = 8000, cancellable = null) {
    const objects = await discover(ms, () => false, cancellable);
    return listDevices(objects)
        .map(d => ({...d, model: modelFromName(d.name), encrypted: isEncrypted(d.manufacturerData)}))
        .filter(d => d.model)
        .sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
}

export class StationMonitor {
    // options: {address, model, interval (s), keepConnected, onState(state), onFound(address, model)}
    constructor(options) {
        this._opts = {...options};
        this._link = null;
        this._failures = 0;
        this._chain = Promise.resolve();
        this._cancellable = new Gio.Cancellable();
        this._wake = null;
        this.state = {connected: false, error: 'starting', updated: null, model: options.model || null};
    }

    start() {
        this._loop().catch(e => console.error(`Bluetti Monitor: poll loop died: ${e}`));
    }

    async stop() {
        this._cancellable.cancel();
        await this._link?.close();
        this._link = null;
    }

    refresh() {
        this._wake?.cancel();
    }

    get stopped() {
        return this._cancellable.is_cancelled();
    }

    // Runs `fn` after any BLE operation already in progress.
    _exclusive(fn) {
        const run = this._chain.then(() => fn());
        this._chain = run.catch(() => {});
        return run;
    }

    async _loop() {
        while (!this.stopped) {
            const started = GLib.get_monotonic_time();
            await this._exclusive(() => this._poll());
            const interval = Math.max(2, this._opts.interval) * Math.min(1 + this._failures, 6);
            const elapsed = (GLib.get_monotonic_time() - started) / 1000;
            this._wake = Gio.Cancellable.new();
            const onStop = this._cancellable.connect(() => this._wake.cancel());
            await sleep(Math.max(500, interval * 1000 - elapsed), this._wake);
            this._cancellable.disconnect(onStop);
        }
    }

    _emit(state) {
        this.state = state;
        if (!this.stopped)
            this._opts.onState?.(state);
    }

    _fail(error) {
        this._failures++;
        const message = error instanceof BleError || error instanceof Error ? error.message : String(error);
        if (this._failures <= 3 || this._failures % 20 === 0)
            console.warn(`Bluetti Monitor: ${message}`);
        // "Gio.IOErrorEnum: GDBus.Error:org.bluez.Error.NotConnected: Not Connected" -> "Not Connected"
        const short = message.replace(/^.*GDBus\.Error:[\w.]+:\s*/, '');
        this._emit({...this.state, connected: false, error: short});
    }

    async _connect() {
        let {address, model} = this._opts;
        const isTarget = d => (address ? d.address === address.toUpperCase() : Boolean(modelFromName(d.name)));
        let objects = await managedObjects();
        let device = listDevices(objects).find(isTarget);
        if (!device) {
            // Not cached by BlueZ (not seen recently): scan for it.
            objects = await discover(12000, objs => listDevices(objs).some(isTarget), this._cancellable);
            device = listDevices(objects).find(isTarget) ?? device;
        }
        if (!device)
            throw new BleError(address ? 'Power station not found nearby' : 'No Bluetti power station found nearby');

        if (isEncrypted(device.manufacturerData))
            throw new BleError(`${device.name} uses BLE encryption, which this extension does not support yet`);

        if (!address || !model) {
            address = device.address;
            model = model || modelFromName(device.name);
            if (!model)
                throw new BleError(`Unsupported device: ${device.name}`);
            this._opts.address = address;
            this._opts.model = model;
            this._opts.onFound?.(address, model);
        }
        this._profile = deviceProfile(model);
        if (!this._profile)
            throw new BleError(`Unsupported model: ${model}`);

        const link = new BleLink(address);
        try {
            await link.open(objects, device.path);
        } catch (e) {
            await link.close();
            throw e;
        }
        this._link = link;
    }

    async _ensureLink() {
        if (this._link?.connected)
            return;
        await this._link?.close();
        this._link = null;
        await this._connect();
    }

    async _readValues() {
        const values = {};
        for (const group of this._profile.reads) {
            const payload = await this._link.request(readCommand(group.addr, group.count));
            for (const f of group.fields) {
                const v = parseField(f, payload, group.addr);
                if (v !== undefined)
                    values[f.name] = v;
            }
        }
        return values;
    }

    _buildState(v) {
        const model = this._profile.model;
        const state = {
            connected: true,
            error: null,
            updated: Date.now() / 1000,
            model,
            interval: this._opts.interval,
            soc: v.total_battery_percent,
            ac_in: v.ac_input_power,
            dc_in: v.dc_input_power,
            ac_out: v.ac_output_power,
            dc_out: v.dc_output_power,
            ac_on: v.ctrl_ac ?? v.ac_output_on,
            dc_on: v.ctrl_dc ?? v.dc_output_on,
            ac_mode: v.ac_output_mode ?? null,
            capacity_wh: CAPACITY_WH[model] ?? null,
            can_switch: {ac: Boolean(this._profile.switches.ac), dc: Boolean(this._profile.switches.dc)},
        };
        return {...state, ...computeEta(state)};
    }

    async _poll() {
        if (this.stopped)
            return;
        try {
            await this._ensureLink();
            const values = await this._readValues();
            this._failures = 0;
            this._emit(this._buildState(values));
        } catch (e) {
            await this._link?.close();
            this._link = null;
            if (!this.stopped)
                this._fail(e);
            return;
        }
        if (!this._opts.keepConnected) {
            await this._link?.close();
            this._link = null;
        }
    }

    // Switches the "ac" or "dc" output; resolves true once the device reports the new state.
    setOutput(output, on) {
        return this._exclusive(async () => {
            await this._ensureLink();
            const field = this._profile.switches[output];
            if (!field)
                throw new BleError(`${output.toUpperCase()} output cannot be switched on this model`);
            await this._link.request(writeCommand(field.addr, on ? 1 : 0));
            await sleep(1000);
            const state = this._buildState(await this._readValues());
            this._emit(state);
            if (!this._opts.keepConnected) {
                await this._link.close();
                this._link = null;
            }
            return state[`${output}_on`] === on;
        }).catch(async e => {
            await this._link?.close();
            this._link = null;
            throw e;
        });
    }
}
