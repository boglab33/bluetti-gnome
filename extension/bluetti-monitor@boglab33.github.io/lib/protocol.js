// Modbus-over-BLE framing used by Bluetti power stations (unencrypted V1/V2).
// Ported from bluetti-bt-lib (registers/, fields/, base_devices/).
//
// Request:  [0x01, fn, addrHi, addrLo, valHi, valLo, crcLo, crcHi]
//   fn 0x03 = read `val` registers from `addr`, fn 0x06 = write `val` to `addr`
// Response: read  -> [0x01, 0x03, byteCount, data..., crcLo, crcHi]
//           write -> echo of the request
//           error -> [0x01, fn | 0x80, code, crcLo, crcHi]

import {DEVICES, DEVICE_NAME_RE, ENUMS} from './devices.js';

export const SERVICE_UUID = '0000ff00-0000-1000-8000-00805f9b34fb';
export const NOTIFY_UUID = '0000ff01-0000-1000-8000-00805f9b34fb';
export const WRITE_UUID = '0000ff02-0000-1000-8000-00805f9b34fb';

const FN_READ = 0x03;
const FN_WRITE = 0x06;

export class ModbusError extends Error {}

export function crc16(bytes, length = bytes.length) {
    let crc = 0xffff;
    for (let i = 0; i < length; i++) {
        crc ^= bytes[i];
        for (let bit = 0; bit < 8; bit++)
            crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
    return crc;
}

function frame(fn, a, b) {
    const bytes = new Uint8Array(8);
    bytes.set([0x01, fn, a >> 8, a & 0xff, b >> 8, b & 0xff]);
    const crc = crc16(bytes, 6);
    bytes[6] = crc & 0xff;
    bytes[7] = crc >> 8;
    return bytes;
}

export function readCommand(addr, count) {
    return {fn: FN_READ, bytes: frame(FN_READ, addr, count), size: 2 * count + 5};
}

export function writeCommand(addr, value) {
    return {fn: FN_WRITE, bytes: frame(FN_WRITE, addr, value), size: 8};
}

// How many bytes the complete response to `cmd` has, given what arrived so far.
export function expectedSize(cmd, buffer) {
    if (buffer.length >= 2 && buffer[1] === (cmd.fn | 0x80))
        return 5;
    return cmd.size;
}

// Validates a complete response and returns its payload.
export function checkResponse(cmd, resp) {
    const crc = crc16(resp, resp.length - 2);
    if (resp.length < 5 || resp[resp.length - 2] !== (crc & 0xff) || resp[resp.length - 1] !== (crc >> 8))
        throw new ModbusError('bad checksum');
    if (resp[1] === (cmd.fn | 0x80))
        throw new ModbusError(`device refused the request (code ${resp[2]})`);
    if (resp.length !== cmd.size)
        throw new ModbusError(`unexpected response length ${resp.length}`);
    return cmd.fn === FN_READ ? resp.subarray(3, -2) : resp.subarray(4, 6);
}

// Model prefix from a BLE name such as "AC200PL2425000061395", or null.
export function modelFromName(name) {
    const m = DEVICE_NAME_RE.exec(name ?? '');
    return m && DEVICES[m[1]] ? m[1] : null;
}

// true / false / null (unknown) from BlueZ ManufacturerData {companyId: bytes}.
export function isEncrypted(manufacturerData) {
    const text = bytes => String.fromCharCode(...bytes.subarray(0, 7));
    for (const bytes of Object.values(manufacturerData ?? {})) {
        const prefix = text(bytes);
        if (prefix === 'BLUETTI')
            return false;
        if (prefix === 'BLUETTE' || prefix === 'BLUETTF')
            return true;
    }
    return null;
}

// Merges nearby fields into as few read requests as possible.
export function planReads(fields, maxGap = 8, maxCount = 32) {
    const sorted = [...fields].sort((a, b) => a.addr - b.addr);
    const groups = [];
    for (const f of sorted) {
        const last = groups.at(-1);
        const end = f.addr + f.size;
        if (last && f.addr - (last.addr + last.count) <= maxGap && end - last.addr <= maxCount) {
            last.count = Math.max(last.count, end - last.addr);
            last.fields.push(f);
        } else {
            groups.push({addr: f.addr, count: f.size, fields: [f]});
        }
    }
    return groups;
}

function ascii(bytes) {
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0)
        end--;
    return String.fromCharCode(...bytes.subarray(0, end).filter(b => b < 0x80));
}

function inRange(f, v) {
    return (f.min === undefined || v >= f.min) && (f.max === undefined || v <= f.max);
}

// Parses one field out of a read payload that starts at register `groupAddr`.
// Returns undefined for values the library would discard.
export function parseField(f, payload, groupAddr) {
    const off = 2 * (f.addr - groupAddr);
    const data = payload.subarray(off, off + 2 * f.size);
    if (data.length !== 2 * f.size)
        return undefined;
    const u16 = (data[0] << 8) | data[1];

    switch (f.type) {
    case 'uint': {
        const v = f.mul ? Math.round(u16 * f.mul * 100) / 100 : u16;
        return inRange(f, v) && v >= 0 ? v : undefined;
    }
    case 'decimal': {
        const v = (u16 / 10 ** (f.scale ?? 0)) * (f.mul ?? 1);
        return inRange(f, v) ? v : undefined;
    }
    case 'bool':
    case 'switch':
        return u16 === 0 || u16 === 1 ? u16 === 1 : undefined;
    case 'bool1':
        return u16 === 1;
    case 'enum':
        return ENUMS[f.enum]?.[u16];
    case 'str':
        return ascii(data);
    case 'swapstr': {
        const swapped = new Uint8Array(data.length);
        for (let i = 0; i + 1 < data.length; i += 2) {
            swapped[i] = data[i + 1];
            swapped[i + 1] = data[i];
        }
        return ascii(swapped);
    }
    default:
        return undefined;
    }
}

// Built-in illustration (images/<name>.svg) by form factor.
const FORM_FACTORS = {
    portable: ['AC200L', 'AC200M', 'AC200PL'],
    modular: ['AC300', 'AC500'],
    tower: ['EP500', 'EP500P'],
    home: ['EP600', 'EP760', 'EP800', 'EP2000', 'AP300'],
};

export function illustrationFor(model) {
    for (const [name, models] of Object.entries(FORM_FACTORS)) {
        if (models.includes(model))
            return name;
    }
    return 'compact';
}

// Register map for a model: fields to poll, and which outputs can be switched.
export function deviceProfile(model) {
    const dev = DEVICES[model];
    if (!dev)
        return null;
    const byName = Object.fromEntries(dev.fields.map(f => [f.name, f]));
    const switches = {};
    for (const [output, name] of [['ac', 'ctrl_ac'], ['dc', 'ctrl_dc']]) {
        if (byName[name]?.type === 'switch')
            switches[output] = byName[name];
    }
    // The device type is only needed once; leave it out of regular polls.
    const pollFields = dev.fields.filter(f => f.name !== 'device_type');
    return {model, protocol: dev.protocol, reads: planReads(pollFields), switches};
}
