// Official product photos, fetched on demand from BLUETTI's own web shops and
// cached in ~/.cache/bluetti-monitor. They are BLUETTI's images, so they are not
// shipped with the extension. Each entry points at the product page; the photo
// URL is read from the shop's product JSON, so it survives image updates.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {cacheFile, fileAge, writeFile} from './files.js';

const US = 'www.bluettipower.com';
const EU = 'www.bluettipower.eu';

// model: [shop host, product handle, index of a clean shot in product.images]
const PRODUCT_PAGES = {
    'AC2A': [US, 'ac2a', 0],
    'AC2P': [EU, 'ac2p-portable-power-station', 0],
    'AC50B': [US, 'ac50b', 0],
    'AC60': [US, 'ac60', 0],
    'AC60P': [EU, 'ac60p', 0],
    'AC70': [US, 'ac70', 0],
    'AC70P': [US, 'bluetti-ac70p', 0],
    'AC180': [US, 'ac180', 0],
    'AC180T': [US, 'ac180t', 0],
    'AC180P': [US, 'ac180p', 0],
    'AC200L': [US, 'ac200l-portable-power-station', 0],
    'AC200PL': [US, 'ac200p-l', 0],
    'AC300': [US, 'bluetti-ac300-b300', 0],
    'AC500': [US, 'ac500-inverter-5000w-b300-or-b300s-required-ac500-cms', 0],
    'AP300': [US, 'apex-300-home-battery-backup', 3],
    'EB3A': [US, 'bluetti-eb3a-portable-power-station', 0],
    'EL10': [US, 'elite-10-mini-portable-power-station', 1],
    'EL30V2': [US, 'elite-30-v2-portable-power-station', 1],
    'EL100V2': [US, 'elite-100-v2-portable-power-station', 1],
    'EP500': [US, 'ep500-2000w-5100wh-solar-generator', 1],
    'EP500P': [US, 'bluetti-ep500pro-home-battery-backup', 0],
    'EP800': [US, 'bluetti-ep800-b500-home-battery-backup', 0],
    'Handsfree 1': [US, 'handsfree1-portable-backpack-power', 0],
};

const MAX_AGE_S = 30 * 24 * 3600;
const PHOTO_WIDTH = 256;

export function hasProductPhoto(model) {
    return model in PRODUCT_PAGES;
}

function photoFile(model) {
    // v2: backgrounds cleared; older cache files are simply ignored.
    return cacheFile(`${model.replace(/[^A-Za-z0-9]+/g, '_')}.v2.png`);
}

function fetchBytes(session, url, accept, cancellable) {
    const msg = Soup.Message.new('GET', url);
    msg.request_headers.append('Accept', accept);
    return new Promise((resolve, reject) => {
        session.send_and_read_async(msg, GLib.PRIORITY_LOW, cancellable, (s, res) => {
            try {
                const bytes = s.send_and_read_finish(res);
                if (msg.get_status() !== Soup.Status.OK)
                    throw new Error(`HTTP ${msg.get_status()} for ${url}`);
                resolve(bytes);
            } catch (e) {
                reject(e);
            }
        });
    });
}

export function createSession() {
    return new Soup.Session({user_agent: 'bluetti-monitor-gnome-extension', timeout: 20});
}

async function downloadPhoto([host, handle, index], session, cancellable) {
    const json = await fetchBytes(session, `https://${host}/products/${handle}.json`, 'application/json', cancellable);
    const product = JSON.parse(new TextDecoder().decode(json.toArray())).product;
    const src = (product.images[index] ?? product.images[0])?.src;
    if (!src)
        throw new Error('no product image');
    // The CDN converts WebP sources to PNG/JPEG when asked, which every
    // gdk-pixbuf can load.
    const url = `${src}${src.includes('?') ? '&' : '?'}width=${PHOTO_WIDTH}`;
    const bytes = await fetchBytes(session, url, 'image/png,image/jpeg', cancellable);
    const head = bytes.toArray().subarray(0, 2);
    const isPng = head[0] === 0x89 && head[1] === 0x50;
    const isJpeg = head[0] === 0xff && head[1] === 0xd8;
    if (!isPng && !isJpeg)
        throw new Error('unexpected image format');
    return bytes;
}

const LIGHT = 236; // r, g and b at least this: background white
const SOFT = 190; // lighter edge pixels next to the background get partial alpha

// A few shop photos are JPEGs on plain white. Make that white transparent by
// flood-filling from the borders, so white parts inside the product stay.
// Returns PNG bytes, or the input unchanged if the corners are not light.
export function clearBackground(bytes) {
    const loader = new GdkPixbuf.PixbufLoader();
    loader.write_bytes(bytes);
    loader.close();
    let pixbuf = loader.get_pixbuf();
    if (!pixbuf.get_has_alpha())
        pixbuf = pixbuf.add_alpha(false, 0, 0, 0);
    const w = pixbuf.get_width(), h = pixbuf.get_height(), rs = pixbuf.get_rowstride();
    const px = pixbuf.get_pixels();
    const at = (x, y) => y * rs + x * 4;
    const isLight = i => px[i + 3] > 0 && px[i] >= LIGHT && px[i + 1] >= LIGHT && px[i + 2] >= LIGHT;

    const corners = [at(0, 0), at(w - 1, 0), at(0, h - 1), at(w - 1, h - 1)];
    if (!corners.every(isLight))
        return bytes;

    const cleared = new Uint8Array(w * h);
    const stack = [];
    const visit = (x, y) => {
        const k = y * w + x;
        if (!cleared[k] && isLight(at(x, y))) {
            cleared[k] = 1;
            stack.push(k);
        }
    };
    for (let x = 0; x < w; x++) {
        visit(x, 0);
        visit(x, h - 1);
    }
    for (let y = 0; y < h; y++) {
        visit(0, y);
        visit(w - 1, y);
    }
    while (stack.length) {
        const k = stack.pop();
        const x = k % w, y = (k - x) / w;
        px[at(x, y) + 3] = 0;
        if (x > 0)
            visit(x - 1, y);
        if (x < w - 1)
            visit(x + 1, y);
        if (y > 0)
            visit(x, y - 1);
        if (y < h - 1)
            visit(x, y + 1);
    }

    // Anti-alias: fade light pixels that touch the cleared background.
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const k = y * w + x;
            if (cleared[k])
                continue;
            const touches = (x > 0 && cleared[k - 1]) || (x < w - 1 && cleared[k + 1]) ||
                (y > 0 && cleared[k - w]) || (y < h - 1 && cleared[k + w]);
            const i = at(x, y);
            const min = Math.min(px[i], px[i + 1], px[i + 2]);
            if (touches && min > SOFT)
                px[i + 3] = Math.round(px[i + 3] * (255 - min) / (255 - SOFT));
        }
    }

    const out = GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(px), GdkPixbuf.Colorspace.RGB, true, 8, w, h, rs);
    const [, png] = out.save_to_bufferv('png', [], []);
    return new GLib.Bytes(png);
}

// Resolves with a local image path for `model`, or null if there is none.
export async function productPhoto(model, session, cancellable = null) {
    const page = PRODUCT_PAGES[model];
    if (!page)
        return null;
    const file = photoFile(model);
    const age = await fileAge(file);
    if (age !== null && age < MAX_AGE_S)
        return file.get_path();
    try {
        await writeFile(file, clearBackground(await downloadPhoto(page, session, cancellable)), cancellable);
        return file.get_path();
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            console.warn(`Bluetti Monitor: no product photo for ${model}: ${e.message}`);
        return age !== null ? file.get_path() : null; // a stale photo beats none
    }
}
