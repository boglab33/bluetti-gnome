// Minimal async BlueZ (org.bluez on the system bus) helpers for one BLE GATT link.
// Uses only Gio/GLib so it also runs under plain `gjs` (see tools/read-station.js).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {NOTIFY_UUID, WRITE_UUID, checkResponse, expectedSize} from './protocol.js';

const BLUEZ = 'org.bluez';
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const CHAR = 'org.bluez.GattCharacteristic1';
const PROPS = 'org.freedesktop.DBus.Properties';

export class BleError extends Error {}

export function sleep(ms, cancellable = null) {
    return new Promise(resolve => {
        let cancelId = 0;
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            if (cancelId)
                cancellable.disconnect(cancelId);
            resolve();
            return GLib.SOURCE_REMOVE;
        });
        if (cancellable) {
            cancelId = cancellable.connect(() => {
                GLib.source_remove(id);
                resolve();
            });
        }
    });
}

export function call(path, iface, method, params = null, {replyType = null, timeout = 25000} = {}) {
    return new Promise((resolve, reject) => {
        Gio.DBus.system.call(BLUEZ, path, iface, method, params,
            replyType ? new GLib.VariantType(replyType) : null,
            Gio.DBusCallFlags.NONE, timeout, null, (conn, res) => {
                try {
                    resolve(conn.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function subscribeProps(path, iface, callback) {
    return Gio.DBus.system.signal_subscribe(BLUEZ, PROPS, 'PropertiesChanged', path, iface,
        Gio.DBusSignalFlags.NONE, (_conn, _sender, _path, _iface, _signal, params) => {
            const [, changed] = params.deepUnpack();
            callback(changed);
        });
}

function unsubscribe(id) {
    if (id)
        Gio.DBus.system.signal_unsubscribe(id);
}

// {path: {interface: {property: value}}} with values fully unpacked.
export async function managedObjects() {
    const reply = await call('/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects', null,
        {replyType: '(a{oa{sa{sv}}})'});
    return reply.recursiveUnpack()[0];
}

export function listDevices(objects) {
    return Object.entries(objects)
        .filter(([, ifaces]) => ifaces[DEVICE])
        .map(([path, ifaces]) => {
            const d = ifaces[DEVICE];
            return {
                path,
                address: d.Address,
                name: d.Name ?? d.Alias ?? '',
                rssi: d.RSSI ?? null,
                connected: Boolean(d.Connected),
                manufacturerData: d.ManufacturerData ?? {},
            };
        });
}

function findAdapter(objects) {
    const adapters = Object.entries(objects).filter(([, i]) => i[ADAPTER]);
    const powered = adapters.find(([, i]) => i[ADAPTER].Powered);
    if (!powered)
        throw new BleError(adapters.length ? 'Bluetooth is turned off' : 'No Bluetooth adapter');
    return powered[0];
}

// Runs an LE scan for up to `ms`, stopping early once `found(objects)` is truthy.
// Returns the last managed-objects snapshot.
export async function discover(ms, found = () => false, cancellable = null) {
    let objects = await managedObjects();
    const adapter = findAdapter(objects);
    await call(adapter, ADAPTER, 'SetDiscoveryFilter',
        new GLib.Variant('(a{sv})', [{Transport: new GLib.Variant('s', 'le')}])).catch(() => {});
    let started = false;
    try {
        await call(adapter, ADAPTER, 'StartDiscovery');
        started = true;
    } catch (e) {
        // InProgress: someone else is scanning, which serves us just as well.
        if (!e.message?.includes('InProgress'))
            throw e;
    }
    try {
        const deadline = GLib.get_monotonic_time() + ms * 1000;
        while (GLib.get_monotonic_time() < deadline && !cancellable?.is_cancelled()) {
            objects = await managedObjects();
            if (found(objects))
                break;
            await sleep(500, cancellable);
        }
    } finally {
        if (started)
            await call(adapter, ADAPTER, 'StopDiscovery').catch(() => {});
    }
    return objects;
}

// One GATT connection to a Bluetti power station.
export class BleLink {
    constructor(address) {
        this.address = address.toUpperCase();
        this.connected = false;
        this._subs = [];
        this._pending = null;
    }

    // `objects` is a managed-objects snapshot that contains the device.
    async open(objects, devicePath) {
        this._path = devicePath;
        this._subs.push(subscribeProps(devicePath, DEVICE, changed => {
            if (changed.Connected && !changed.Connected.deepUnpack())
                this._lost(new BleError('Connection lost'));
        }));

        if (!objects[devicePath][DEVICE].Connected) {
            let lastError;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    await call(devicePath, DEVICE, 'Connect', null, {timeout: 30000});
                    lastError = null;
                    break;
                } catch (e) {
                    lastError = e;
                    await sleep(1000);
                }
            }
            if (lastError)
                throw new BleError(`Cannot connect: ${lastError.message}`);
        }

        // Wait for GATT services to be resolved, then find our characteristics.
        let notifyPath, writePath;
        for (let i = 0; i < 50 && !(notifyPath && writePath); i++) {
            const objs = await managedObjects();
            const dev = objs[devicePath]?.[DEVICE];
            if (!dev?.Connected)
                throw new BleError('Disconnected while setting up');
            if (dev.ServicesResolved) {
                for (const [path, ifaces] of Object.entries(objs)) {
                    if (!path.startsWith(`${devicePath}/`) || !ifaces[CHAR])
                        continue;
                    if (ifaces[CHAR].UUID === NOTIFY_UUID)
                        notifyPath = path;
                    else if (ifaces[CHAR].UUID === WRITE_UUID)
                        writePath = path;
                }
            }
            if (!(notifyPath && writePath))
                await sleep(200);
        }
        if (!(notifyPath && writePath))
            throw new BleError('Not a Bluetti device (GATT service missing)');

        this._notifyPath = notifyPath;
        this._writePath = writePath;
        this._subs.push(subscribeProps(notifyPath, CHAR, changed => {
            if (changed.Value)
                this._onData(changed.Value.deepUnpack());
        }));
        await call(notifyPath, CHAR, 'StartNotify');
        this.connected = true;
    }

    // Sends a Modbus command and resolves with the response payload.
    async request(cmd, timeoutMs = 5000) {
        // The notification with the answer can arrive before BlueZ completes the
        // previous WriteValue; writing again then fails with InProgress.
        await this._lastWrite;
        if (!this.connected)
            throw new BleError('Not connected');
        if (this._pending)
            throw new BleError('Request already in flight');

        return new Promise((resolve, reject) => {
            const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                this._finish(null, new BleError('No response from the power station'));
                return GLib.SOURCE_REMOVE;
            });
            this._pending = {cmd, resolve, reject, timer, buffer: new Uint8Array(0)};
            this._lastWrite = call(this._writePath, CHAR, 'WriteValue',
                new GLib.Variant('(aya{sv})', [Array.from(cmd.bytes), {}]))
                .catch(e => this._finish(null, new BleError(`Write failed: ${e.message}`)));
        });
    }

    _onData(bytes) {
        const p = this._pending;
        if (!p)
            return;
        const buffer = new Uint8Array(p.buffer.length + bytes.length);
        buffer.set(p.buffer);
        buffer.set(bytes, p.buffer.length);
        p.buffer = buffer;
        const size = expectedSize(p.cmd, buffer);
        if (buffer.length < size)
            return;
        try {
            this._finish(checkResponse(p.cmd, buffer.subarray(0, size)), null);
        } catch (e) {
            this._finish(null, e);
        }
    }

    _finish(result, error) {
        const p = this._pending;
        if (!p)
            return;
        this._pending = null;
        GLib.source_remove(p.timer);
        if (error)
            p.reject(error);
        else
            p.resolve(result);
    }

    _lost(error) {
        this.connected = false;
        this._finish(null, error);
    }

    async close() {
        const wasConnected = this.connected;
        this._lost(new BleError('Closed'));
        this._subs.forEach(unsubscribe);
        this._subs = [];
        if (wasConnected && this._notifyPath)
            await call(this._notifyPath, CHAR, 'StopNotify').catch(() => {});
        if (this._path)
            await call(this._path, DEVICE, 'Disconnect').catch(() => {});
    }
}
