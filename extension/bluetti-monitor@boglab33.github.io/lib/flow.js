// Power-flow diagram: solar/DC and grid inputs on top, the battery ring in the
// middle, DC/USB and AC outputs below. Dots run along the lines in the
// direction of the energy flow, faster with more power.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {GREEN, ORANGE, RED, formatPower, rgb, text, themeOf} from './draw.js';

const NODE_R = 21;
const RING_R = 54;
const RING_W = 9;
const DOT_SPACING = 16;

// --- icons, drawn around (x, y) in a ~18 px box with the current source ---

function iconSolar(cr, x, y) {
    cr.setLineWidth(1.6);
    // tilted panel
    cr.moveTo(x - 6, y - 6);
    cr.lineTo(x + 8, y - 6);
    cr.lineTo(x + 6, y + 4);
    cr.lineTo(x - 8, y + 4);
    cr.closePath();
    cr.stroke();
    cr.moveTo(x - 7, y - 1);
    cr.lineTo(x + 7, y - 1);
    cr.moveTo(x - 1.6, y - 6);
    cr.lineTo(x - 3.6, y + 4);
    cr.moveTo(x + 3.2, y - 6);
    cr.lineTo(x + 1.2, y + 4);
    // stand
    cr.moveTo(x - 1, y + 4);
    cr.lineTo(x - 1, y + 8);
    cr.moveTo(x - 4, y + 8);
    cr.lineTo(x + 2, y + 8);
    cr.stroke();
}

function iconGrid(cr, x, y) {
    cr.setLineWidth(1.5);
    // pylon legs and lattice
    cr.moveTo(x - 5, y + 9);
    cr.lineTo(x - 1.5, y - 8);
    cr.lineTo(x + 1.5, y - 8);
    cr.lineTo(x + 5, y + 9);
    cr.moveTo(x - 8, y - 4);
    cr.lineTo(x + 8, y - 4);
    cr.moveTo(x - 6, y + 1);
    cr.lineTo(x + 6, y + 1);
    cr.moveTo(x - 2.4, y - 4);
    cr.lineTo(x + 3.4, y + 1);
    cr.moveTo(x + 2.4, y - 4);
    cr.lineTo(x - 3.4, y + 1);
    cr.moveTo(x - 4, y + 5);
    cr.lineTo(x + 4.6, y + 9);
    cr.moveTo(x + 4, y + 5);
    cr.lineTo(x - 4.6, y + 9);
    cr.stroke();
}

function iconSocket(cr, x, y) {
    cr.setLineWidth(1.6);
    cr.arc(x, y, 8, 0, 2 * Math.PI);
    cr.stroke();
    cr.arc(x - 3.2, y, 1.7, 0, 2 * Math.PI);
    cr.fill();
    cr.arc(x + 3.2, y, 1.7, 0, 2 * Math.PI);
    cr.fill();
}

function iconUsb(cr, x, y) {
    cr.setLineWidth(1.5);
    cr.moveTo(x, y + 6);
    cr.lineTo(x, y - 6);
    cr.moveTo(x, y + 2);
    cr.lineTo(x - 5, y - 1);
    cr.lineTo(x - 5, y - 3);
    cr.moveTo(x, y + 4);
    cr.lineTo(x + 5, y + 1);
    cr.lineTo(x + 5, y - 1.5);
    cr.stroke();
    // arrow head, plug end, branch ends
    cr.moveTo(x - 2.8, y - 5);
    cr.lineTo(x + 2.8, y - 5);
    cr.lineTo(x, y - 9.5);
    cr.closePath();
    cr.fill();
    cr.arc(x, y + 7.5, 2.2, 0, 2 * Math.PI);
    cr.fill();
    cr.arc(x - 5, y - 4.3, 1.7, 0, 2 * Math.PI);
    cr.fill();
    cr.rectangle(x + 3.4, y - 4.8, 3.2, 3.2);
    cr.fill();
}

// Vertical, then a rounded corner, then horizontal: sampled every pixel so
// dots can be placed by distance along it.
function elbow(x0, y0, x1, y1, radius) {
    const sx = Math.sign(x1 - x0), sy = Math.sign(y1 - y0);
    const pts = [];
    for (let y = y0; sy * (y1 - sy * radius - y) > 0; y += sy)
        pts.push([x0, y]);
    const cx = x0 + sx * radius, cy = y1 - sy * radius;
    const steps = Math.ceil(radius * Math.PI / 2);
    for (let i = 0; i <= steps; i++) {
        const t = i / steps * Math.PI / 2;
        pts.push([cx - sx * radius * Math.cos(t), cy + sy * radius * Math.sin(t)]);
    }
    for (let x = x0 + sx * radius + sx; sx * (x1 - x) >= 0; x += sx)
        pts.push([x, y1]);
    return pts;
}

// Pixels per second for the moving dots.
function speed(watts) {
    return 14 + 26 * Math.log10(1 + watts / 5);
}

export const PowerFlow = GObject.registerClass(
class PowerFlow extends St.DrawingArea {
    _init() {
        super._init({x_expand: true, style: 'min-width: 340px; height: 222px;'});
        this._state = null;
        this._stale = true;
        this._open = false;
        this._timeline = new Clutter.Timeline({actor: this, duration: 1000, repeat_count: -1});
        this._timeline.connect('new-frame', () => this.queue_repaint());
        this.connect('destroy', () => {
            this._timeline.stop();
            this._timeline = null;
        });
    }

    update(state, stale) {
        this._state = state;
        this._stale = stale;
        this.queue_repaint();
        this._syncAnimation();
    }

    // Animate only while the menu is open.
    setOpen(open) {
        this._open = open;
        this._syncAnimation();
    }

    _moving() {
        const s = this._state;
        if (!s || this._stale)
            return false;
        return ['ac_in', 'dc_in', 'ac_out', 'dc_out'].some(k => s[k] > 0) || s.eta_kind === 'full';
    }

    _syncAnimation() {
        if (!this._timeline)
            return;
        const run = this._open && this._moving();
        if (run && !this._timeline.is_playing())
            this._timeline.start();
        else if (!run && this._timeline.is_playing())
            this._timeline.stop();
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        try {
            this._draw(cr, w, h);
        } finally {
            cr.$dispose();
        }
    }

    _draw(cr, w, h) {
        const {fg, font} = themeOf(this);
        const s = this._state ?? {};
        const live = !this._stale;
        const now = GLib.get_monotonic_time() / 1e6;
        const cx = w / 2, cy = h / 2;
        const m = NODE_R + 6;
        const join = 13; // lines enter the ring this far above / below its centre
        const ringOuter = RING_R + RING_W / 2;
        const ringGap = Math.sqrt(ringOuter ** 2 - join ** 2) + 5;

        const nodes = [
            {key: 'dc_in', label: 'Solar / DC', x: m, y: m, input: true, icon: iconSolar},
            {key: 'ac_in', label: 'Grid', x: w - m, y: m, input: true, icon: iconGrid},
            {key: 'dc_out', label: 'DC / USB', x: m, y: h - m, input: false, icon: iconUsb},
            {key: 'ac_out', label: 'AC', x: w - m, y: h - m, input: false, icon: iconSocket},
        ];

        cr.setLineCap(1); // ROUND
        for (const n of nodes) {
            const top = n.y < cy, left = n.x < cx;
            const value = s[n.key];
            const active = live && value > 0;
            const color = n.input ? GREEN : ORANGE;
            const path = elbow(n.x, n.y + (top ? NODE_R + 3 : -NODE_R - 3),
                cx + (left ? -ringGap : ringGap), cy + (top ? -join : join), 16);

            // line
            cr.newPath();
            cr.setLineWidth(3);
            if (active)
                rgb(cr, color, 0.3);
            else
                rgb(cr, fg, 0.1);
            cr.moveTo(...path[0]);
            for (const p of path)
                cr.lineTo(...p);
            cr.stroke();

            // moving dots: from the node into the ring for inputs, out of it for outputs
            if (active) {
                const len = path.length - 1;
                const offset = (now * speed(value)) % DOT_SPACING;
                for (let d = offset; d < len; d += DOT_SPACING) {
                    const along = n.input ? d : len - d;
                    const [x, y] = path[Math.round(along)];
                    rgb(cr, color, Math.min(1, d / 8, (len - d) / 8));
                    cr.arc(x, y, 2.6, 0, 2 * Math.PI);
                    cr.fill();
                }
            }

            // node: halo, disc, icon
            cr.newPath();
            if (active) {
                rgb(cr, color, 0.22);
                cr.arc(n.x, n.y, NODE_R + 4, 0, 2 * Math.PI);
                cr.fill();
                rgb(cr, color);
            } else {
                rgb(cr, fg, 0.1);
            }
            cr.arc(n.x, n.y, NODE_R, 0, 2 * Math.PI);
            cr.fill();
            if (active)
                cr.setSourceRGBA(1, 1, 1, 1);
            else
                rgb(cr, fg, 0.55);
            n.icon(cr, n.x, n.y);

            // value and caption beside the node
            const tx = left ? n.x + NODE_R + 9 : n.x - NODE_R - 9;
            const align = left ? 'left' : 'right';
            const shown = value === undefined || value === null ? null : value;
            rgb(cr, fg, live ? 1 : 0.5);
            text(cr, font, formatPower(shown), tx, n.y - 1, {size: 17, bold: true, align, valign: 'bottom'});
            rgb(cr, fg, 0.6);
            text(cr, font, n.label, tx, n.y + 1, {size: 11, align});
        }

        this._drawBattery(cr, font, fg, s, live, cx, cy, now);
    }

    _drawBattery(cr, font, fg, s, live, cx, cy, now) {
        const start = 0.75 * Math.PI, sweep = 1.5 * Math.PI; // gap at the bottom
        const soc = typeof s.soc === 'number' ? Math.max(0, Math.min(100, s.soc)) : null;
        const color = soc === null || soc >= 30 ? GREEN : soc >= 15 ? ORANGE : RED;

        cr.setLineWidth(RING_W);
        cr.newPath(); // text leaves a current point; arc() would draw a line from it
        rgb(cr, fg, 0.1);
        cr.arc(cx, cy, RING_R, start, start + sweep);
        cr.stroke();

        if (soc !== null && soc > 0) {
            const end = start + sweep * soc / 100;
            rgb(cr, color, live ? 1 : 0.45);
            cr.arc(cx, cy, RING_R, start, end);
            cr.stroke();
            // charging: a light sweeps along the filled part
            if (live && s.eta_kind === 'full') {
                const p = (now % 2.2) / 2.2;
                const at = start + (end - start) * p;
                const glow = Math.sin(p * Math.PI);
                cr.setSourceRGBA(1, 1, 1, 0.55 * glow);
                cr.arc(cx, cy, RING_R, Math.max(start, at - 0.18), Math.min(end, at + 0.18));
                cr.stroke();
            }
        }

        // percentage, and the estimate under it
        let eta = null;
        if (live && s.eta_kind === 'charged')
            eta = ['Full', ''];
        else if (live && (s.eta_kind === 'full' || s.eta_kind === 'empty') && s.eta_minutes !== null && s.eta_minutes !== undefined)
            eta = [formatMinutes(s.eta_minutes), s.eta_kind === 'full' ? 'to full' : 'left'];

        const big = soc === null ? '—' : `${Math.round(soc)}`;
        const [bw] = text(cr, font, big, 0, 0, {size: 34, bold: true, measure: true});
        const [pw] = soc === null ? [0] : text(cr, font, '%', 0, 0, {size: 15, bold: true, measure: true});
        const y = eta ? cy - 8 : cy + 2;
        const x0 = cx - (bw + pw + 1) / 2;
        rgb(cr, fg, live ? 1 : 0.5);
        text(cr, font, big, x0, y, {size: 34, bold: true, valign: 'middle'});
        if (soc !== null)
            text(cr, font, '%', x0 + bw + 1, y + 6, {size: 15, bold: true, valign: 'middle'});
        if (eta) {
            rgb(cr, fg, 0.85);
            text(cr, font, eta[0], cx, cy + 15, {size: 11, bold: true, align: 'center'});
            rgb(cr, fg, 0.6);
            if (eta[1])
                text(cr, font, eta[1], cx, cy + 29, {size: 10, align: 'center'});
        }
    }
});

function formatMinutes(minutes) {
    if (minutes < 60)
        return `${minutes} min`;
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
}
