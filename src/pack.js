// Tiny file builders with no dependencies: PNG images (solid shapes) and ZIP archives (stored).
// Used to generate the Microsoft Teams app package (manifest.json + two icons).
import zlib from 'node:zlib';

const crc32 = (buf) => zlib.crc32(buf) >>> 0;

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** RGBA PNG from a pixel function (x, y) => [r, g, b, a]. */
export function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      raw.set([r, g, b, a], row + 1 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const hex = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16));

// The Nexus hub mark: a ring with a centre dot and four satellite dots, anti-aliased by coverage.
function hubCoverage(x, y, size) {
  const c = size / 2;
  const s = size / 64; // shapes are designed on a 64-unit grid
  const d = (cx, cy) => Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
  const ring = Math.abs(d(c, c) - 15 * s) < 3 * s;
  const dot = d(c, c) < 6 * s;
  const sats = [[c, c - 24 * s], [c, c + 24 * s], [c - 24 * s, c], [c + 24 * s, c]].some(([a, b]) => d(a, b) < 4.5 * s);
  return ring || dot || sats;
}

/** Square full-colour icon (Teams: 192×192): accent background, white hub mark. */
export function colorIcon(accent, size = 192) {
  const [r, g, b] = hex(accent);
  return png(size, size, (x, y) => (hubCoverage(x, y, size) ? [255, 255, 255, 255] : [r, g, b, 255]));
}

/** 32×32 outline icon: white mark on a transparent background (Teams requirement). */
export function outlineIcon() {
  return png(32, 32, (x, y) => (hubCoverage(x, y, 32) ? [255, 255, 255, 255] : [0, 0, 0, 0]));
}

/** ZIP archive (no compression) from [{name, data}]. */
export function zip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
