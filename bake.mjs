// Removes the splats inside the erase marks from a .spz (SPZ v2/v3). Used by serve.mjs (automatic) and bake-erase.mjs (publish).
import fs from "node:fs";
import zlib from "node:zlib";

// same table as ORIENTATIONS in main.js (degrees, three.js "XYZ" euler)
const ORI = [[0, 0, 0], [180, 0, 0], [90, 0, 0], [-90, 0, 0], [0, 0, 180], [0, 180, 0]];
function rot([ax, ay, az]) {
  const d = Math.PI / 180, [a, b, c] = [ax * d, ay * d, az * d];
  const [ca, sa, cb, sb, cc, sc] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b), Math.cos(c), Math.sin(c)];
  return [
    [cb * cc, -cb * sc, sb],
    [ca * sc + sa * sb * cc, ca * cc - sa * sb * sc, -sa * cb],
    [sa * sc - ca * sb * cc, sa * cc + ca * sb * sc, ca * cb],
  ];
}

// Windows can refuse to rename over a file that is being served or read; try a few times, then copy over it instead
function replaceFile(tmp, out) {
  let err;
  for (let i = 0; i < 6; i++) {
    try { fs.renameSync(tmp, out); return; } catch (e) { err = e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); }
  }
  try { fs.copyFileSync(tmp, out); fs.unlinkSync(tmp); } catch (e) {
    throw new Error("could not replace " + out + " (" + (err && err.code) + "). Close anything using it and save again; the new file is waiting as " + tmp);
  }
}

// marks: [{ p:[x,y,z] (world), r } or { t:"box", c:[x,y,z] (world), s:[w,h,d] metres, yaw (degrees about up) }]; orientation: index into ORI. Writes `out` (atomically). Returns { total, removed, per:[count per mark] }.
export function bakeFile({ src, marks, orientation = 0, out }) {
  const R = rot(ORI[orientation] || [0, 0, 0]); // world = R * file, so file = R^T * world
  const boxes = marks.filter((m) => m.t === "box").map((m) => {
    const th = ((m.yaw || 0) * Math.PI) / 180;
    return { c: m.c, cs: Math.cos(th), sn: Math.sin(th), h: [m.s[0] / 2, m.s[1] / 2, m.s[2] / 2], n: 0 }; // a cube turned about the world up axis
  });
  const spheres = marks.filter((m) => m.t === "sphere").map((m) => { // a sphere (an ellipsoid if stretched), turned like the cube
    const th = ((m.yaw || 0) * Math.PI) / 180;
    return { c: m.c, cs: Math.cos(th), sn: Math.sin(th), h: [m.s[0] / 2, m.s[1] / 2, m.s[2] / 2], n: 0 };
  });
  const balls = marks.filter((m) => m.t !== "box" && m.t !== "sphere").map((m) => ({
    c: [R[0][0] * m.p[0] + R[1][0] * m.p[1] + R[2][0] * m.p[2], R[0][1] * m.p[0] + R[1][1] * m.p[1] + R[2][1] * m.p[2], R[0][2] * m.p[0] + R[1][2] * m.p[1] + R[2][2] * m.p[2]],
    r: m.r, r2: m.r * m.r, n: 0,
  }));
  const buf = zlib.gunzipSync(fs.readFileSync(src));
  if (buf.readUInt32LE(0) !== 0x5053474e) throw new Error("not an SPZ file");
  const version = buf.readUInt32LE(4), N = buf.readUInt32LE(8), shDeg = buf[12], frac = buf[13];
  const shDim = [0, 3, 8, 15][shDeg], rotB = version >= 3 ? 4 : 3;
  if (shDim === undefined || version < 2 || version > 3) throw new Error("unsupported SPZ (version " + version + ", SH " + shDeg + ")");
  const sizes = [N * 9, N, N * 3, N * 3, N * rotB, N * shDim * 3];
  if (16 + sizes.reduce((a, b) => a + b, 0) !== buf.length) throw new Error("unexpected SPZ layout; left unchanged");
  const keep = new Uint8Array(N).fill(1), s = 1 / (1 << frac);
  let removed = 0;
  for (let i = 0; i < N && (balls.length || boxes.length || spheres.length); i++) {
    const o = 16 + i * 9;
    let x = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16); if (x & 0x800000) x -= 0x1000000;
    let y = buf[o + 3] | (buf[o + 4] << 8) | (buf[o + 5] << 16); if (y & 0x800000) y -= 0x1000000;
    let z = buf[o + 6] | (buf[o + 7] << 8) | (buf[o + 8] << 16); if (z & 0x800000) z -= 0x1000000;
    x *= s; y *= s; z *= s;
    for (const b of boxes) {
      // world = R * file; then into the cube's own frame (undo its turn about the up axis)
      const wx = R[0][0] * x + R[0][1] * y + R[0][2] * z - b.c[0], wy = R[1][0] * x + R[1][1] * y + R[1][2] * z - b.c[1], wz = R[2][0] * x + R[2][1] * y + R[2][2] * z - b.c[2];
      const lx = b.cs * wx - b.sn * wz, lz = b.sn * wx + b.cs * wz;
      if (lx >= -b.h[0] && lx <= b.h[0] && wy >= -b.h[1] && wy <= b.h[1] && lz >= -b.h[2] && lz <= b.h[2]) { b.n++; if (keep[i]) { keep[i] = 0; removed++; } }
    }
    for (const b of spheres) {
      const wx = R[0][0] * x + R[0][1] * y + R[0][2] * z - b.c[0], wy = R[1][0] * x + R[1][1] * y + R[1][2] * z - b.c[1], wz = R[2][0] * x + R[2][1] * y + R[2][2] * z - b.c[2];
      const lx = (b.cs * wx - b.sn * wz) / b.h[0], ly = wy / b.h[1], lz = (b.sn * wx + b.cs * wz) / b.h[2];
      if (lx * lx + ly * ly + lz * lz <= 1) { b.n++; if (keep[i]) { keep[i] = 0; removed++; } }
    }
    for (const b of balls) {
      const dx = x - b.c[0]; if (dx > b.r || dx < -b.r) continue; // many brush balls: skip the far ones cheaply
      const dy = y - b.c[1]; if (dy > b.r || dy < -b.r) continue;
      const dz = z - b.c[2];
      if (dx * dx + dy * dy + dz * dz <= b.r2) { b.n++; if (keep[i]) { keep[i] = 0; removed++; } }
    }
  }
  const M = N - removed;
  const outBuf = Buffer.alloc(16 + [M * 9, M, M * 3, M * 3, M * rotB, M * shDim * 3].reduce((a, b) => a + b, 0));
  buf.copy(outBuf, 0, 0, 16);
  outBuf.writeUInt32LE(M, 8);
  let off = 16, so = 16;
  for (const size of sizes) {
    const per = size / N;
    for (let i = 0; i < N; i++) if (keep[i]) { buf.copy(outBuf, off, so + i * per, so + (i + 1) * per); off += per; }
    so += size;
  }
  const gz = zlib.gzipSync(outBuf, { level: 6 });
  if (zlib.gunzipSync(gz).readUInt32LE(8) !== M) throw new Error("verification failed");
  const tmp = out + ".tmp";
  fs.writeFileSync(tmp, gz);
  replaceFile(tmp, out);
  return { total: N, removed, per: [...balls, ...boxes, ...spheres].map((b) => b.n), mb: gz.length / 1048576 };
}
