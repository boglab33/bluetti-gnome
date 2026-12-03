// Power and battery history for the chart: every reading for the last hour,
// one-minute averages for the last 24 hours. Saved to ~/.cache/bluetti-monitor
// so the chart survives a re-login.

import GLib from 'gi://GLib';

import {cacheFile, readFile, writeFile} from './files.js';

export const RAW_KEEP = 3600;
const MINUTES_KEEP = 24 * 3600;

export class History {
    constructor() {
        this.device = '';
        this.raw = []; // [t, in W, out W, soc %]
        this.minutes = [];
        this._bucket = null;
        this._last = 0;
        this._dirty = false;
    }

    // A different station starts a fresh history.
    setDevice(address) {
        if (address && this.device && address !== this.device)
            this.clear();
        if (address)
            this.device = address;
    }

    clear() {
        this.raw = [];
        this.minutes = [];
        this._bucket = null;
        this._last = 0;
        this._dirty = true;
    }

    add(t, inW, outW, soc) {
        if (!(t > this._last))
            return false;
        this._last = t;
        this._dirty = true;
        this.raw.push([t, inW, outW, soc]);
        this._trim(this.raw, t - RAW_KEEP);

        const minute = Math.floor(t / 60) * 60;
        if (this._bucket && this._bucket.minute !== minute)
            this._flush();
        this._bucket ??= {minute, n: 0, in: 0, out: 0, soc};
        const b = this._bucket;
        b.n++;
        b.in += inW;
        b.out += outW;
        b.soc = soc;
        return true;
    }

    _flush() {
        const b = this._bucket;
        this._bucket = null;
        this.minutes.push([b.minute + 30, b.in / b.n, b.out / b.n, b.soc]);
        this._trim(this.minutes, b.minute - MINUTES_KEEP);
    }

    _trim(list, oldest) {
        let i = 0;
        while (i < list.length && list[i][0] < oldest)
            i++;
        if (i)
            list.splice(0, i);
    }

    // Points of the last `range` seconds, oldest first.
    points(range, now) {
        const from = now - range;
        if (range <= RAW_KEEP)
            return this.raw.filter(p => p[0] >= from);
        const pts = this.minutes.filter(p => p[0] >= from);
        const b = this._bucket;
        if (b)
            pts.push([b.minute + 30, b.in / b.n, b.out / b.n, b.soc]);
        return pts;
    }

    async load() {
        try {
            const data = JSON.parse(new TextDecoder().decode(await readFile(cacheFile('history.json'))));
            if (data.version !== 1)
                return;
            // Merge under anything recorded while loading.
            const keep = this.raw;
            this.device ||= data.device ?? '';
            this.raw = [...(data.raw ?? []).filter(p => !keep.length || p[0] < keep[0][0]), ...keep];
            this.minutes = [...(data.minutes ?? []), ...this.minutes].sort((a, b) => a[0] - b[0]);
            this._last = this.raw.at(-1)?.[0] ?? 0;
            const now = Date.now() / 1000;
            this._trim(this.raw, now - RAW_KEEP);
            this._trim(this.minutes, now - MINUTES_KEEP);
        } catch {
            // no history yet, or unreadable: start empty
        }
    }

    _json() {
        const minutes = [...this.minutes];
        if (this._bucket) {
            const b = this._bucket;
            minutes.push([b.minute + 30, b.in / b.n, b.out / b.n, b.soc]);
        }
        const round = p => [Math.round(p[0]), Math.round(p[1]), Math.round(p[2]), p[3]];
        return JSON.stringify({version: 1, device: this.device, raw: this.raw.map(round), minutes: minutes.map(round)});
    }

    save() {
        if (!this._dirty)
            return;
        this._dirty = false;
        const bytes = new GLib.Bytes(new TextEncoder().encode(this._json()));
        writeFile(cacheFile('history.json'), bytes).catch(e => {
            console.warn(`Bluetti Monitor: could not save history: ${e.message}`);
        });
    }
}
