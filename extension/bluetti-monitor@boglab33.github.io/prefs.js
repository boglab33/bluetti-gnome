// Preferences: choose the power station (scan), update rate, panel text, data source.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {scanStations} from './lib/station.js';

export default class BluettiMonitorPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings; // keep alive with the window

        const page = new Adw.PreferencesPage({title: 'General', icon_name: 'battery-level-70-symbolic'});
        window.add(page);

        // --- Power station ---------------------------------------------------
        const deviceGroup = new Adw.PreferencesGroup({title: 'Power station'});
        page.add(deviceGroup);

        const current = new Adw.ActionRow();
        const forget = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: 'Forget and detect automatically',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        forget.connect('clicked', () => {
            settings.set_string('device-address', '');
            settings.set_string('device-model', '');
        });
        current.add_suffix(forget);
        deviceGroup.add(current);

        const updateCurrent = () => {
            const address = settings.get_string('device-address');
            const model = settings.get_string('device-model');
            current.title = address ? `Bluetti ${model}` : 'Automatic';
            current.subtitle = address || 'Uses the first supported power station found nearby';
            forget.visible = Boolean(address);
        };
        settings.connect('changed::device-address', updateCurrent);
        settings.connect('changed::device-model', updateCurrent);
        updateCurrent();

        const scanGroup = new Adw.PreferencesGroup({
            title: 'Nearby',
            description: 'Power stations in Bluetooth range. Models with BLE encryption need the bluetti-monitor daemon.',
        });
        const scanButton = new Gtk.Button({label: 'Scan', valign: Gtk.Align.CENTER});
        scanGroup.set_header_suffix(scanButton);
        page.add(scanGroup);

        const placeholder = new Adw.ActionRow({title: 'Press Scan to look for power stations'});
        scanGroup.add(placeholder);
        let found = [];
        scanButton.connect('clicked', () => {
            scanButton.sensitive = false;
            scanButton.label = 'Scanning…';
            found.forEach(row => scanGroup.remove(row));
            found = [];
            placeholder.title = 'Scanning…';
            placeholder.visible = true;
            scanStations(8000).then(stations => {
                placeholder.title = 'No Bluetti power stations found';
                placeholder.visible = stations.length === 0;
                for (const s of stations) {
                    const row = new Adw.ActionRow({
                        title: s.name,
                        subtitle: s.encrypted ? `${s.address} · encrypted, not supported` : s.address,
                    });
                    const use = new Gtk.Button({label: 'Use', valign: Gtk.Align.CENTER, sensitive: !s.encrypted});
                    use.connect('clicked', () => {
                        settings.set_string('device-model', s.model);
                        settings.set_string('device-address', s.address);
                    });
                    row.add_suffix(use);
                    scanGroup.add(row);
                    found.push(row);
                }
            }).catch(e => {
                placeholder.title = `Scan failed: ${e.message}`;
            }).finally(() => {
                scanButton.sensitive = true;
                scanButton.label = 'Scan';
            });
        });

        // --- Updates ----------------------------------------------------------
        const updatesGroup = new Adw.PreferencesGroup({title: 'Updates'});
        page.add(updatesGroup);

        const interval = new Adw.SpinRow({
            title: 'Update interval',
            subtitle: 'Seconds between readings',
            adjustment: new Gtk.Adjustment({lower: 2, upper: 600, step_increment: 1, page_increment: 10}),
        });
        settings.bind('interval', interval, 'value', Gio.SettingsBindFlags.DEFAULT);
        updatesGroup.add(interval);

        const keep = new Adw.SwitchRow({
            title: 'Stay connected',
            subtitle: 'Faster and lighter. The BLUETTI phone app cannot connect while this is on.',
        });
        settings.bind('keep-connected', keep, 'active', Gio.SettingsBindFlags.DEFAULT);
        updatesGroup.add(keep);

        // --- Top bar ----------------------------------------------------------
        const panelGroup = new Adw.PreferencesGroup({title: 'Top bar'});
        page.add(panelGroup);
        const showPower = new Adw.SwitchRow({
            title: 'Show power',
            subtitle: 'Total input and output next to the battery level, e.g. +1650 −450 W',
        });
        settings.bind('show-power', showPower, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(showPower);

        // --- Picture ----------------------------------------------------------
        const pictureGroup = new Adw.PreferencesGroup({title: 'Picture in the menu'});
        page.add(pictureGroup);
        const photo = new Adw.SwitchRow({
            title: 'Official product photo',
            subtitle: 'Downloaded once from BLUETTI’s web shop (bluettipower.com) and cached. Off: a built-in illustration.',
        });
        settings.bind('download-photo', photo, 'active', Gio.SettingsBindFlags.DEFAULT);
        pictureGroup.add(photo);
        pictureGroup.add(this._customPictureRow(window, settings));

        // --- Advanced ---------------------------------------------------------
        const advancedGroup = new Adw.PreferencesGroup({title: 'Advanced'});
        page.add(advancedGroup);
        const backends = ['builtin', 'daemon'];
        const backend = new Adw.ComboRow({
            title: 'Data source',
            subtitle: 'The daemon is a separate service, needed only for encrypted models',
            model: Gtk.StringList.new(['Built-in Bluetooth', 'bluetti-monitor daemon']),
        });
        const syncBackend = () => {
            const isBuiltin = settings.get_string('backend') !== 'daemon';
            backend.selected = isBuiltin ? 0 : 1;
            for (const w of [deviceGroup, scanGroup, updatesGroup])
                w.sensitive = isBuiltin;
        };
        backend.connect('notify::selected', () => settings.set_string('backend', backends[backend.selected]));
        settings.connect('changed::backend', syncBackend);
        syncBackend();
        advancedGroup.add(backend);
    }

    // "Your own picture" row: preview, choose a file, reset.
    _customPictureRow(window, settings) {
        const row = new Adw.ActionRow({title: 'Your own picture'});
        const preview = new Gtk.Image({pixel_size: 40, valign: Gtk.Align.CENTER});
        const choose = new Gtk.Button({label: 'Choose…', valign: Gtk.Align.CENTER});
        const reset = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: 'Remove',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        row.add_prefix(preview);
        row.add_suffix(choose);
        row.add_suffix(reset);

        const sync = () => {
            const path = settings.get_string('custom-image');
            row.subtitle = path ? GLib.path_get_basename(path) : 'A photo of your own station instead of the one above';
            preview.visible = Boolean(path);
            reset.visible = Boolean(path);
            if (path)
                preview.set_from_file(path);
        };
        settings.connect('changed::custom-image', sync);
        sync();

        reset.connect('clicked', () => settings.set_string('custom-image', ''));
        choose.connect('clicked', () => {
            const filter = new Gtk.FileFilter({name: 'Images'});
            filter.add_pixbuf_formats();
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            const dialog = new Gtk.FileDialog({title: 'Choose a picture', filters, default_filter: filter});
            dialog.open(window, null, (d, res) => {
                try {
                    const file = d.open_finish(res);
                    if (file?.get_path())
                        settings.set_string('custom-image', file.get_path());
                } catch {
                    // dismissed
                }
            });
        });
        return row;
    }
}
