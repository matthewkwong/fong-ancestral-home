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

// marks: [{ p:[x,y,z] (world), r } or { t:"box", c:[x,y,z] (world), s:[w,h,d] metres, yaw, pitch, roll (degrees; turn = Ry*Rx*Rz) }]; orientation: index into ORI. Writes `out` (atomically). Returns { total, removed, per:[count per mark] }.
// inverse (transpose) of the turn Ry(yaw) * Rx(pitch) * Rz(roll), degrees: takes a world offset into the shape's own frame
function invTurn(m) {
  const d = Math.PI / 180, y = (m.yaw || 0) * d, x = (m.pitch || 0) * d, z = (m.roll || 0) * d;
  const cy = Math.cos(y), sy = Math.sin(y), cx = Math.cos(x), sx = Math.sin(x), cz = Math.cos(z), sz = Math.sin(z);
  // R = Ry * Rx * Rz
  const r = [
    cy * cz + sy * sx * sz, -cy * sz + sy * sx * cz, sy * cx,
    cx * sz, cx * cz, -sx,
    -sy * cz + cy * sx * sz, sy * sz + cy * sx * cz, cy * cx,
  ];
  return [r[0], r[3], r[6], r[1], r[4], r[7], r[2], r[5], r[8]]; // transpose
}
export function bakeFile({ src, marks, orientation = 0, out }) {
  const R = rot(ORI[orientation] || [0, 0, 0]); // world = R * file, so file = R^T * world
  const boxes = marks.filter((m) => m.t === "box").map((m) => {
    return { c: m.c, T: invTurn(m), h: [m.s[0] / 2, m.s[1] / 2, m.s[2] / 2], n: 0 }; // a cube, turned (and tilted) any way
  });
  const spheres = marks.filter((m) => m.t === "sphere").map((m) => { // a sphere (an ellipsoid if stretched), turned like the cube
    return { c: m.c, T: invTurn(m), h: [m.s[0] / 2, m.s[1] / 2, m.s[2] / 2], n: 0 };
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
      const T = b.T, lx = T[0] * wx + T[1] * wy + T[2] * wz, ly = T[3] * wx + T[4] * wy + T[5] * wz, lz = T[6] * wx + T[7] * wy + T[8] * wz;
      if (lx >= -b.h[0] && lx <= b.h[0] && ly >= -b.h[1] && ly <= b.h[1] && lz >= -b.h[2] && lz <= b.h[2]) { b.n++; if (keep[i]) { keep[i] = 0; removed++; } }
    }
    for (const b of spheres) {
      const wx = R[0][0] * x + R[0][1] * y + R[0][2] * z - b.c[0], wy = R[1][0] * x + R[1][1] * y + R[1][2] * z - b.c[1], wz = R[2][0] * x + R[2][1] * y + R[2][2] * z - b.c[2];
      const T = b.T, lx = (T[0] * wx + T[1] * wy + T[2] * wz) / b.h[0], ly = (T[3] * wx + T[4] * wy + T[5] * wz) / b.h[1], lz = (T[6] * wx + T[7] * wy + T[8] * wz) / b.h[2];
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
