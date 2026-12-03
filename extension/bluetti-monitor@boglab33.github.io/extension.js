// Bluetti Monitor: top-bar indicator for a Bluetti power station.
// Data comes straight from the power station over Bluetooth LE (lib/station.js),
// or optionally from the bluetti-monitor daemon over D-Bus (lib/daemon.js).

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {HistoryChart} from './lib/chart.js';
import {DaemonBackend} from './lib/daemon.js';
import {fileExists} from './lib/files.js';
import {PowerFlow} from './lib/flow.js';
import {History} from './lib/history.js';
import {createSession, hasProductPhoto, productPhoto} from './lib/photos.js';
import {illustrationFor} from './lib/protocol.js';
import {StationMonitor} from './lib/station.js';

const AC_MODES = {
    STOP: 'Off',
    INVERTER_OUTPUT: 'Inverter (from battery)',
    BYPASS_OUTPUT_C: 'Grid passthrough',
    BYPASS_OUTPUT_D: 'Grid passthrough',
    LOAD_MATCHING: 'Load matching',
};

// Settings that need the backend to be recreated when they change.
const BACKEND_KEYS = ['backend', 'device-address', 'device-model', 'interval', 'keep-connected'];

function watts(v) {
    return v === null || v === undefined ? '—' : `${Math.round(v)} W`;
}

function formatAge(seconds) {
    if (seconds < 60)
        return `${Math.max(0, Math.round(seconds))} s ago`;
    if (seconds < 3600)
        return `${Math.round(seconds / 60)} min ago`;
    return `${Math.round(seconds / 3600)} h ago`;
}

// The built-in BLE monitor behind the same small interface as DaemonBackend.
class BuiltinBackend {
    constructor(settings, onState) {
        this._monitor = new StationMonitor({
            address: settings.get_string('device-address'),
            model: settings.get_string('device-model'),
            interval: settings.get_uint('interval'),
            keepConnected: settings.get_boolean('keep-connected'),
            onState,
            // Remember the auto-detected station. The backend restarts on this
            // settings change, which is harmless right after detection.
            onFound: (address, model) => {
                settings.set_string('device-model', model);
                settings.set_string('device-address', address);
            },
        });
    }

    start() {
        this._monitor.start();
    }

    stop() {
        return this._monitor.stop().catch(() => {});
    }

    refresh() {
        this._monitor.refresh();
    }

    setOutput(output, on) {
        return this._monitor.setOutput(output, on);
    }
}

// A non-clickable "label ........ value" row.
const InfoRow = GObject.registerClass(
class InfoRow extends PopupMenu.PopupBaseMenuItem {
    _init(label) {
        super._init({reactive: false, can_focus: false});
        this.add_child(new St.Label({text: label, x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        this._value = new St.Label({
            text: '—',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-feature-settings: "tnum";',
        });
        this.add_child(this._value);
    }

    setValue(text) {
        this._value.text = text;
    }
});

const BluettiIndicator = GObject.registerClass(
class BluettiIndicator extends PanelMenu.Button {
    _init(extension) {
        // 0.5: the menu opens centered under the button.
        super._init(0.5, 'Bluetti Monitor');

        this._extension = extension;
        this._settings = extension.getSettings();
        this._state = null;
        this._busy = false;
        this._photos = new Map(); // model -> cached photo path (null: none/loading)
        this._photoCancellable = new Gio.Cancellable();
        this._history = new History();
        this._history.setDevice(this._settings.get_string('device-address'));
        this._history.load().then(() => this._chart?.refresh());

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._icon = new St.Icon({icon_name: 'battery-missing-symbolic', style_class: 'system-status-icon'});
        this._label = new St.Label({
            text: '—',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-feature-settings: "tnum";',
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._buildMenu();
        this.connect('destroy', () => this._onDestroyed());

        this._settingsIds = [
            this._settings.connect('changed', (_s, key) => {
                if (BACKEND_KEYS.includes(key))
                    this._scheduleRestart();
                else
                    this._render();
            }),
        ];
        this._startBackend();

        // Re-render periodically so "updated N s ago" and staleness stay
        // current; save the chart history every 5 minutes.
        let ticks = 0;
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._render();
            if (++ticks % 60 === 0)
                this._history.save();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _startBackend() {
        const onState = state => {
            if (this._backend === backend) {
                this._state = state;
                this._render();
            }
        };
        const backend = this._settings.get_string('backend') === 'daemon'
            ? new DaemonBackend(onState)
            : new BuiltinBackend(this._settings, onState);
        this._backend = backend;
        this._state = null;
        backend.start();
        this._render();
    }

    // Several keys usually change together (address + model), so debounce.
    _scheduleRestart() {
        if (this._restartId)
            GLib.source_remove(this._restartId);
        this._restartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._restartId = 0;
            // Let the old backend drop its Bluetooth link before the new one
            // connects, or its Disconnect would cut the shared link.
            const old = this._backend;
            this._backend = null;
            Promise.resolve(old?.stop()).finally(() => {
                if (!this._destroyed)
                    this._startBackend();
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _buildMenu() {
        // Header: picture of the station, model name and connection status.
        const header = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        // Shop photos are transparent PNGs (white backgrounds are cleared on
        // download, see lib/photos.js), so they sit directly on the menu.
        this._picture = new St.Icon({icon_size: 84, y_align: Clutter.ActorAlign.CENTER});
        header.add_child(this._picture);
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 4px; padding-left: 8px;',
        });
        this._titleLabel = new St.Label({text: 'Bluetti', style: 'font-weight: bold; font-size: larger;'});
        this._statusLabel = new St.Label({style: 'font-size: smaller;', opacity: 200});
        this._statusLabel.clutter_text.line_wrap = true;
        text.add_child(this._titleLabel);
        text.add_child(this._statusLabel);
        header.add_child(text);
        this.menu.addMenuItem(header);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        // Animated power flow: inputs -> battery -> outputs.
        const flowItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._flow = new PowerFlow();
        this._flow.colorSource = this.menu.box;
        flowItem.add_child(this._flow);
        this.menu.addMenuItem(flowItem);

        const chartItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._chart = new HistoryChart(this._history, this._settings.get_uint('chart-range'));
        this._chart.connect('range-changed', (_c, seconds) => this._settings.set_uint('chart-range', seconds));
        this._chart.colorSource = this.menu.box;
        chartItem.add_child(this._chart);
        this.menu.addMenuItem(chartItem);

        this._acModeRow = new InfoRow('AC mode');
        this.menu.addMenuItem(this._acModeRow);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._switches = {
            ac: new PopupMenu.PopupSwitchMenuItem('AC output', false),
            // The DC switch also powers the USB ports; there is no separate USB control.
            dc: new PopupMenu.PopupSwitchMenuItem('DC / USB output', false),
        };
        for (const [output, item] of Object.entries(this._switches)) {
            item.connect('toggled', (_item, on) => this._onSwitch(output, item, on));
            this.menu.addMenuItem(item);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Refresh now', () => this._backend?.refresh());
        this.menu.addAction('Settings', () => this._extension.openPreferences());

        this.menu.connect('open-state-changed', (_m, open) => {
            this._flow.setOpen(open);
            if (open)
                this._render();
        });
    }

    _isStale(s) {
        if (!s?.updated)
            return true;
        const maxAge = Math.max(30, (s.interval ?? 15) * 5);
        return Date.now() / 1000 - s.updated > maxAge;
    }

    _render() {
        if (!this._backend)
            return; // destroyed; late callbacks may still arrive
        const s = this._state;
        const haveData = s && s.soc !== undefined && s.soc !== null;
        const stale = !haveData || !s.connected || this._isStale(s);

        // --- panel ---
        if (!haveData) {
            this._icon.icon_name = 'battery-missing-symbolic';
            this._label.text = '—';
        } else {
            const level = Math.min(100, Math.round(s.soc / 10) * 10);
            const inW = (s.ac_in ?? 0) + (s.dc_in ?? 0);
            const outW = (s.ac_out ?? 0) + (s.dc_out ?? 0);
            let suffix = '';
            if (s.eta_kind === 'full')
                suffix = '-charging';
            else if (level === 100 && inW > 0)
                suffix = '-charged';
            else if (inW > 0)
                suffix = '-plugged-in';
            this._icon.icon_name = `battery-level-${level}${suffix}-symbolic`;

            let text = `${s.soc}%`;
            if (this._settings.get_boolean('show-power') && (inW > 0 || outW > 0))
                text += `  +${Math.round(inW)} −${Math.round(outW)} W`;
            this._label.text = text;
        }
        this._icon.opacity = stale ? 128 : 255;
        this._label.opacity = stale ? 128 : 255;

        // --- menu ---
        const model = s?.model || this._settings.get_string('device-model');
        this._titleLabel.text = `Bluetti ${model ?? ''}`.trim();
        this._updatePicture(model);
        const age = s?.updated ? formatAge(Date.now() / 1000 - s.updated) : null;
        let status;
        if (!s || s.error === 'starting')
            status = 'Connecting…';
        else if (!s.connected && !age)
            status = s.error ?? 'Not connected';
        else if (!s.connected)
            status = `${s.error ?? 'Not connected'} · last data ${age}`;
        else
            status = `Updated ${age}`;
        this._statusLabel.text = status;

        const d = haveData ? s : null;
        this._flow.update(d, stale);
        if (d && s.connected && s.updated) {
            const inW = (d.ac_in ?? 0) + (d.dc_in ?? 0);
            const outW = (d.ac_out ?? 0) + (d.dc_out ?? 0);
            this._history.setDevice(this._settings.get_string('device-address'));
            this._history.add(s.updated, inW, outW, d.soc);
        }
        if (this.menu.isOpen)
            this._chart.refresh();
        this._acModeRow.setValue(AC_MODES[d?.ac_mode] ?? d?.ac_mode ?? '—');
        this._acModeRow.visible = Boolean(d?.ac_mode);

        if (!this._busy) {
            for (const [output, item] of Object.entries(this._switches)) {
                const supported = s?.can_switch?.[output] ?? true; // the daemon does not report it
                item.visible = supported;
                this._syncSwitch(item, Boolean(s?.[`${output}_on`]));
                item.setSensitive(Boolean(haveData && s.connected));
            }
        }
    }

    // Picture priority: the user's own file, the official product photo
    // (downloaded once, cached), the built-in illustration.
    _updatePicture(model) {
        const custom = this._settings.get_string('custom-image');
        let path = null;
        if (custom !== this._customChecked) {
            // Checked once per path, asynchronously.
            this._customChecked = custom;
            this._customExists = false;
            if (custom) {
                fileExists(custom).then(exists => {
                    if (this._customChecked === custom) {
                        this._customExists = exists;
                        this._render();
                    }
                });
            }
        }
        if (custom && this._customExists) {
            path = custom;
        } else if (model && this._settings.get_boolean('download-photo') && hasProductPhoto(model)) {
            if (!this._photos.has(model)) {
                this._photos.set(model, null); // shows the illustration meanwhile
                this._session ??= createSession();
                productPhoto(model, this._session, this._photoCancellable).then(photo => {
                    this._photos.set(model, photo);
                    this._render();
                });
            }
            path = this._photos.get(model);
        }
        path ??= `${this._extension.path}/images/${illustrationFor(model)}.svg`;
        if (path !== this._picturePath) {
            this._picturePath = path;
            this._picture.gicon = Gio.FileIcon.new(Gio.File.new_for_path(path));
        }
    }

    // Since GNOME 46 'toggled' also fires on programmatic changes, so mute it.
    _syncSwitch(item, state) {
        this._syncing = true;
        try {
            item.setToggleState(state);
        } finally {
            this._syncing = false;
        }
    }

    _onSwitch(output, item, on) {
        if (this._syncing || this._busy)
            return;
        // Turning an output off cuts power to whatever is plugged in
        // (maybe this PC, or the Wi-Fi router), so ask first.
        if (!on) {
            const name = output === 'ac' ? 'AC' : 'DC / USB';
            const sockets = output === 'ac' ? 'AC sockets' : '12 V and USB ports';
            this._confirm(
                `Turn off ${name} output?`,
                `Everything plugged into the ${sockets} loses power (now ${watts(this._state?.[`${output}_out`])}).`,
                'Turn Off',
                ok => {
                    if (ok)
                        this._setOutput(output, on);
                    else
                        this._syncSwitch(item, true);
                });
            return;
        }
        this._setOutput(output, on);
    }

    async _setOutput(output, on) {
        const backend = this._backend;
        if (!backend)
            return; // restarting after a settings change
        this._busy = true;
        Object.values(this._switches).forEach(item => item.setSensitive(false));
        try {
            const ok = await backend.setOutput(output, on);
            if (!ok && backend === this._backend)
                Main.notify('Bluetti Monitor', `The power station did not confirm switching ${output.toUpperCase()} ${on ? 'on' : 'off'}.`);
        } catch (e) {
            if (backend === this._backend)
                Main.notify('Bluetti Monitor', `Could not switch ${output.toUpperCase()} output: ${e.message}`);
        } finally {
            this._busy = false;
            this._render();
        }
    }

    _confirm(title, description, actionLabel, callback) {
        const dialog = new ModalDialog.ModalDialog({destroyOnClose: true});
        dialog.contentLayout.add_child(new Dialog.MessageDialogContent({title, description}));
        let answered = false;
        const answer = ok => {
            if (answered)
                return;
            answered = true;
            dialog.close();
            callback(ok);
        };
        dialog.setButtons([
            {label: 'Cancel', action: () => answer(false), key: Clutter.KEY_Escape},
            {label: actionLabel, action: () => answer(true)},
        ]);
        dialog.connect('closed', () => answer(false));
        dialog.open();
    }

    // Runs on 'destroy', also when the shell tears actors down itself (logout).
    _onDestroyed() {
        this._destroyed = true;
        this._photoCancellable.cancel();
        this._session?.abort();
        this._session = null;
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._restartId) {
            GLib.source_remove(this._restartId);
            this._restartId = 0;
        }
        this._settingsIds?.forEach(id => this._settings.disconnect(id));
        this._settingsIds = null;
        this._backend?.stop();
        this._backend = null;
        this._history.save();
    }
});

export default class BluettiMonitorExtension extends Extension {
    enable() {
        this._indicator = new BluettiIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
