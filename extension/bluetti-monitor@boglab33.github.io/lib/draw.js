// Small Cairo helpers shared by the power-flow diagram and the history chart.

import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';

// GNOME palette
export const GREEN = [0x33 / 255, 0xd1 / 255, 0x7a / 255];
export const ORANGE = [0xff / 255, 0xa3 / 255, 0x48 / 255];
export const BLUE = [0x62 / 255, 0xa0 / 255, 0xea / 255];
export const RED = [0xed / 255, 0x33 / 255, 0x3b / 255];

export function rgb(cr, [r, g, b], alpha = 1) {
    cr.setSourceRGBA(r, g, b, alpha);
}

// Foreground colour and font of a St widget, so drawings follow the shell theme.
// Non-activatable menu items are styled :insensitive (greyed out), so the
// widgets take their colour from `colorSource` (the menu box) when set.
export function themeOf(widget) {
    const node = widget.get_theme_node();
    const c = (widget.colorSource ?? widget).get_theme_node().get_foreground_color();
    return {fg: [c.red / 255, c.green / 255, c.blue / 255], font: node.get_font()};
}

export function isDark(fg) {
    return 0.2126 * fg[0] + 0.7152 * fg[1] + 0.0722 * fg[2] > 0.5; // light text: dark theme
}

// Draws `str` at (x, y). align: left|center|right, valign: top|middle|bottom.
// Returns [width, height] in pixels.
export function text(cr, font, str, x, y, {size = 12, bold = false, align = 'left', valign = 'top', measure = false} = {}) {
    const layout = PangoCairo.create_layout(cr);
    const fd = font.copy();
    fd.set_absolute_size(size * Pango.SCALE);
    fd.set_weight(bold ? Pango.Weight.BOLD : Pango.Weight.NORMAL);
    layout.set_font_description(fd);
    layout.set_text(str, -1);
    const [, logical] = layout.get_pixel_extents();
    if (!measure) {
        const dx = align === 'center' ? logical.width / 2 : align === 'right' ? logical.width : 0;
        const dy = valign === 'middle' ? logical.height / 2 : valign === 'bottom' ? logical.height : 0;
        cr.moveTo(x - dx - logical.x, y - dy - logical.y);
        PangoCairo.show_layout(cr, layout);
    }
    return [logical.width, logical.height];
}

export function roundedRect(cr, x, y, w, h, r) {
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

export function formatPower(w) {
    if (w === null || w === undefined)
        return '—';
    if (Math.abs(w) >= 1000)
        return `${(w / 1000).toFixed(w >= 10000 ? 0 : 1)} kW`;
    return `${Math.round(w)} W`;
}
