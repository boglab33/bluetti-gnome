// Backend that reads the optional bluetti-monitor daemon over the D-Bus session bus.
// Used for models the built-in BLE code cannot handle (BLE encryption).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const BUS_NAME = 'io.github.BluettiMonitor';
const OBJECT_PATH = '/io/github/BluettiMonitor';
const IFACE_XML = `
<node>
  <interface name="io.github.BluettiMonitor">
    <method name="GetState"><arg type="s" direction="out" name="state"/></method>
    <method name="Refresh"/>
    <method name="SetOutput">
      <arg type="s" direction="in" name="output"/>
      <arg type="b" direction="in" name="on"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <signal name="StateChanged"><arg type="s" name="state"/></signal>
  </interface>
</node>`;
const BluettiProxy = Gio.DBusProxy.makeProxyWrapper(IFACE_XML);

export class DaemonBackend {
    constructor(onState) {
        this._onState = onState;
        this._cancellable = new Gio.Cancellable();
        this._state = null;
    }

    start() {
        this._proxy = new BluettiProxy(Gio.DBus.session, BUS_NAME, OBJECT_PATH, (proxy, error) => {
            if (error) {
                if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.error(`Bluetti Monitor: ${error.message}`);
                return;
            }
            this._signalId = proxy.connectSignal('StateChanged', (_p, _s, [json]) => this._setJson(json));
            this._ownerId = proxy.connect('notify::g-name-owner', () => this._onOwner());
            this._onOwner();
        }, this._cancellable, Gio.DBusProxyFlags.DO_NOT_AUTO_START);
    }

    stop() {
        this._cancellable.cancel();
        if (this._proxy) {
            if (this._signalId)
                this._proxy.disconnectSignal(this._signalId);
            if (this._ownerId)
                this._proxy.disconnect(this._ownerId);
            this._proxy = null;
        }
    }

    _call(method, params, timeoutMs) {
        return new Promise((resolve, reject) => {
            this._proxy.call(method, params, Gio.DBusCallFlags.NONE, timeoutMs, this._cancellable,
                (proxy, res) => {
                    try {
                        resolve(proxy.call_finish(res).deepUnpack());
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _emit() {
        if (this._proxy?.g_name_owner)
            this._onState(this._state ?? {connected: false, error: 'starting', updated: null});
        else
            this._onState({connected: false, error: 'bluetti-monitor daemon is not running', updated: null});
    }

    _onOwner() {
        if (this._proxy?.g_name_owner) {
            this._call('GetState', null, 5000)
                .then(([json]) => this._setJson(json))
                .catch(e => console.warn(`Bluetti Monitor: GetState failed: ${e.message}`));
        }
        this._emit();
    }

    _setJson(json) {
        try {
            this._state = JSON.parse(json);
        } catch (e) {
            console.warn(`Bluetti Monitor: bad state JSON: ${e.message}`);
            return;
        }
        this._emit();
    }

    refresh() {
        this._call('Refresh', null, 5000).catch(() => {});
    }

    async setOutput(output, on) {
        const [ok] = await this._call('SetOutput', new GLib.Variant('(sb)', [output, on]), 90000);
        return ok;
    }
}
