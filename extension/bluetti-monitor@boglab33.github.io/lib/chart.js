// History chart: input (green area), output (orange area) and battery level
// (blue line), for the last 15 min / 1 h / 24 h. Hover shows the values.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {BLUE, GREEN, ORANGE, formatPower, isDark, rgb, roundedRect, text, themeOf} from './draw.js';

const RANGES = [[15 * 60, '15 min'], [3600, '1 h'], [24 * 3600, '24 h']];
const PAD = {left: 2, right: 2, top: 16, bottom: 16};

function hex([r, g, b]) {
    return `#${[r, g, b].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
}

function niceMax(v) {
    const m = Math.max(v, 50) * 1.1;
    const p = 10 ** Math.floor(Math.log10(m));
    for (const f of [1, 2, 2.5, 5, 10]) {
        if (f * p >= m)
            return f * p;
    }
    return 10 * p;
}

function clock(t) {
    return GLib.DateTime.new_from_unix_local(Math.round(t)).format('%H:%M');
}

// Splits points into runs without gaps (the station was off or out of range).
function runs(pts) {
    if (pts.length < 2)
        return pts.length ? [pts] : [];
    const dts = pts.slice(1).map((p, i) => p[0] - pts[i][0]).sort((a, b) => a - b);
    const gap = Math.max(90, 3 * dts[Math.floor(dts.length / 2)]);
    const out = [[pts[0]]];
    for (let i = 1; i < pts.length; i++) {
        if (pts[i][0] - pts[i - 1][0] > gap)
            out.push([]);
        out.at(-1).push(pts[i]);
    }
    return out;
}

const ChartArea = GObject.registerClass(
class ChartArea extends St.DrawingArea {
    _init(history) {
        super._init({reactive: true, x_expand: true, style: 'min-width: 340px; height: 120px;'});
        this._history = history;
        this.range = 3600;
        this._hoverX = null;
        this.connect('motion-event', (_a, event) => {
            const [x, y] = event.get_coords();
            const [ok, lx] = this.transform_stage_point(x, y);
            this._hoverX = ok ? lx : null;
            this.queue_repaint();
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('leave-event', () => {
            this._hoverX = null;
            this.queue_repaint();
            return Clutter.EVENT_PROPAGATE;
        });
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
        const now = Date.now() / 1000;
        const range = this.range;
        const pts = this._history.points(range, now);
        const pw = w - PAD.left - PAD.right, ph = h - PAD.top - PAD.bottom;
        const max = niceMax(Math.max(0, ...pts.map(p => Math.max(p[1], p[2]))));
        const X = t => PAD.left + (t - (now - range)) / range * pw;
        const Y = v => PAD.top + ph * (1 - v / max);
        const S = soc => PAD.top + ph * (1 - soc / 100);

        // grid and axis labels
        cr.setLineWidth(1);
        cr.setDash([2, 3], 0);
        rgb(cr, fg, 0.12);
        for (const f of [0, 0.5, 1]) {
            cr.moveTo(PAD.left, Math.round(PAD.top + ph * f) + 0.5);
            cr.lineTo(w - PAD.right, Math.round(PAD.top + ph * f) + 0.5);
        }
        cr.stroke();
        cr.setDash([], 0);
        rgb(cr, fg, 0.55);
        text(cr, font, formatPower(max), PAD.left, 1, {size: 10});
        text(cr, font, formatPower(max / 2), PAD.left, PAD.top + ph / 2 - 1, {size: 10, valign: 'bottom'});
        text(cr, font, '100%', w - PAD.right, 1, {size: 10, align: 'right'});
        text(cr, font, clock(now - range), PAD.left, h - 1, {size: 10, valign: 'bottom'});
        text(cr, font, clock(now - range / 2), PAD.left + pw / 2, h - 1, {size: 10, align: 'center', valign: 'bottom'});
        text(cr, font, 'now', w - PAD.right, h - 1, {size: 10, align: 'right', valign: 'bottom'});

        if (!pts.length) {
            rgb(cr, fg, 0.5);
            text(cr, font, 'Collecting data…', w / 2, PAD.top + ph / 2, {size: 12, align: 'center', valign: 'middle'});
            return;
        }

        const segments = runs(pts);
        cr.setLineJoin(1); // ROUND
        for (const [idx, color] of [[1, GREEN], [2, ORANGE]]) {
            for (const run of segments) {
                // area
                cr.moveTo(X(run[0][0]), Y(0));
                for (const p of run)
                    cr.lineTo(X(p[0]), Y(p[idx]));
                cr.lineTo(X(run.at(-1)[0]), Y(0));
                cr.closePath();
                rgb(cr, color, idx === 1 ? 0.28 : 0.2);
                cr.fill();
                // line
                cr.moveTo(X(run[0][0]), Y(run[0][idx]));
                for (const p of run)
                    cr.lineTo(X(p[0]), Y(p[idx]));
                rgb(cr, color, 0.95);
                cr.setLineWidth(1.6);
                cr.stroke();
                if (run.length === 1) {
                    cr.arc(X(run[0][0]), Y(run[0][idx]), 1.6, 0, 2 * Math.PI);
                    cr.fill();
                }
            }
        }
        for (const run of segments) {
            cr.moveTo(X(run[0][0]), S(run[0][3]));
            for (const p of run)
                cr.lineTo(X(p[0]), S(p[3]));
            rgb(cr, BLUE, 0.9);
            cr.setLineWidth(1.4);
            cr.stroke();
        }

        if (this._hoverX !== null)
            this._drawHover(cr, font, fg, pts, X, Y, S, w, h);
    }

    _drawHover(cr, font, fg, pts, X, Y, S, w, h) {
        let best = pts[0];
        for (const p of pts) {
            if (Math.abs(X(p[0]) - this._hoverX) < Math.abs(X(best[0]) - this._hoverX))
                best = p;
        }
        const x = X(best[0]);
        rgb(cr, fg, 0.4);
        cr.setLineWidth(1);
        cr.moveTo(Math.round(x) + 0.5, PAD.top);
        cr.lineTo(Math.round(x) + 0.5, h - PAD.bottom);
        cr.stroke();
        for (const [y, color] of [[Y(best[1]), GREEN], [Y(best[2]), ORANGE], [S(best[3]), BLUE]]) {
            rgb(cr, color);
            cr.arc(x, y, 3, 0, 2 * Math.PI);
            cr.fill();
        }

        const lines = [
            [clock(best[0]), fg],
            [`In ${formatPower(best[1])}`, GREEN],
            [`Out ${formatPower(best[2])}`, ORANGE],
            [`Battery ${Math.round(best[3])}%`, BLUE],
        ];
        const sizes = lines.map(([t]) => text(cr, font, t, 0, 0, {size: 11, bold: true, measure: true}));
        const bw = Math.max(...sizes.map(s => s[0])) + 16;
        const lh = Math.max(...sizes.map(s => s[1]));
        const bh = lh * lines.length + 10;
        let bx = x + 10;
        if (bx + bw > w)
            bx = x - 10 - bw;
        const by = PAD.top;
        if (isDark(fg))
            cr.setSourceRGBA(0.1, 0.1, 0.1, 0.92);
        else
            cr.setSourceRGBA(1, 1, 1, 0.95);
        roundedRect(cr, bx, by, bw, bh, 8);
        cr.fill();
        lines.forEach(([t, color], i) => {
            rgb(cr, color);
            text(cr, font, t, bx + 8, by + 5 + i * lh, {size: 11, bold: true});
        });
    }
});

// Legend, range buttons and the chart.
export const HistoryChart = GObject.registerClass({
    Signals: {'range-changed': {param_types: [GObject.TYPE_UINT]}},
}, class HistoryChart extends St.BoxLayout {
    _init(history, range = 3600) {
        super._init({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style: 'spacing: 6px;'});
        const header = new St.BoxLayout({x_expand: true});
        const legend = new St.BoxLayout({x_expand: true, style: 'spacing: 5px;'});
        for (const [label, color] of [['In', GREEN], ['Out', ORANGE], ['Battery', BLUE]]) {
            legend.add_child(new St.Widget({
                y_align: Clutter.ActorAlign.CENTER,
                style: `background-color: ${hex(color)}; border-radius: 4px; width: 8px; height: 8px;`,
            }));
            legend.add_child(new St.Label({
                text: label,
                y_align: Clutter.ActorAlign.CENTER,
                style: 'font-size: smaller; margin-right: 8px;',
            }));
        }
        header.add_child(legend);

        this._area = new ChartArea(history);
        this._buttons = RANGES.map(([seconds, label]) => {
            const button = new St.Button({label, can_focus: true, style_class: 'bluetti-range'});
            button.connect('clicked', () => this.setRange(seconds));
            button._seconds = seconds;
            header.add_child(button);
            return button;
        });
        this.add_child(header);
        this.add_child(this._area);
        this.setRange(range, false);
    }

    setRange(seconds, notify = true) {
        this._area.range = seconds;
        for (const b of this._buttons) {
            if (b._seconds === seconds)
                b.add_style_pseudo_class('checked');
            else
                b.remove_style_pseudo_class('checked');
        }
        this._area.queue_repaint();
        if (notify)
            this.emit('range-changed', seconds);
    }

    refresh() {
        this._area.queue_repaint();
    }

    // Draw with the text colour of another actor (see themeOf in draw.js).
    set colorSource(actor) {
        this._area.colorSource = actor;
    }
});
