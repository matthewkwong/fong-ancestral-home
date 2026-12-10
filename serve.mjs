// Tiny static server (no dependencies). Run:  node serve.mjs
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 8080);
const types = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript",
  ".json": "application/json", ".css": "text/css", ".wasm": "application/wasm", ".webp": "image/webp",
  ".png": "image/png", ".jpg": "image/jpeg", ".sog": "application/octet-stream", ".spz": "application/octet-stream",
  ".ply": "application/octet-stream",
  ".woff2": "font/woff2",
};

import { bakeFile } from "./bake.mjs";
const readJ = (f) => { try { return JSON.parse(fs.readFileSync(path.join(root, f), "utf8")); } catch { return null; } };
const bake = { state: "idle", removed: 0, total: 0, error: "", file: "" };
let pending = null, baking = false;
function queueBake(data, name) { pending = { data, name }; if (!baking) runBake(); }

// ---- erase marks are kept PER SPLAT: erase-<splat name>.json, and every save bakes into the splat named in the page's URL (?splat=...) ----
const stemOf = (n) => n.replace(/\.spz$/i, "");
const cfgName = () => decodeURIComponent(String((readJ("config.json") || {}).splat || "").split("?")[0].split("/").pop());
// only plain .spz files that really are in the site folder (never .original.spz, never a path)
const safeSplat = (n) => { n = String(n || ""); return /^[\w.\- ()]+\.spz$/i.test(n) && !n.includes("..") && !/\.original\.spz$/i.test(n) && fs.existsSync(path.join(root, n)) ? n : null; };
const eraseFile = (name) => "erase-" + stemOf(name) + ".json";
// one-time migration of the old single erase.json (it belonged to whatever config.json named) to the per-splat layout
try {
  const cn = cfgName(), oldF = path.join(root, "erase.json");
  if (cn && fs.existsSync(oldF) && !fs.existsSync(path.join(root, eraseFile(cn)))) {
    fs.copyFileSync(oldF, path.join(root, eraseFile(cn)));
    const bdir = path.join(root, "erase-backups"), stem = stemOf(cn);
    if (fs.existsSync(bdir)) for (const n of fs.readdirSync(bdir)) {
      if (n.includes("__")) continue;
      const m1 = n.match(/^(erase|named)-(.+\.json)$/);
      if (m1) fs.renameSync(path.join(bdir, n), path.join(bdir, m1[1] + "-" + stem + "__" + m1[2]));
    }
    console.log("migrated erase.json and its backups to " + eraseFile(cn) + " (erase.json itself is left untouched)");
  }
} catch (e) { console.error("erase migration skipped:", e.message); }
function runBake() {
  baking = true;
  setTimeout(() => {
    const { data, name } = pending; pending = null;
    try {
      bake.state = "working"; bake.error = "";
      const cfg = readJ("config.json") || {};
      if (!safeSplat(name)) throw new Error(name + " is not a .spz file in the site folder");
      // the splat file is updated in place. The untouched original is kept once as <name>.original.spz, and every update starts from it,
      // so removing a mark brings those splats back.
      const orig = name.replace(/\.spz$/, ".original.spz");
      if (!fs.existsSync(path.join(root, orig))) fs.copyFileSync(path.join(root, name), path.join(root, orig));
      const r = bakeFile({ src: path.join(root, orig), marks: data.spheres || [], orientation: data.orientation ?? readJ("path.json")?.orientation ?? cfg.orientation ?? 0, out: path.join(root, name) });
      Object.assign(bake, { state: "done", removed: r.removed, total: r.total, file: name });
      console.log(`updated ${name}: ${r.removed} splats removed by ${data.spheres.length} marks`);
    } catch (e) { bake.state = "error"; bake.error = String(e.message || e); console.error("bake failed:", e); }
    baking = false;
    if (pending) runBake();
  }, 50);
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  // author tool: the Erase panel posts its marks here. They are saved as erase.json and baked into
  // the splat file (in place) right away. The untouched original is kept as <name>.original.spz.
  if (req.method === "POST" && url.pathname === "/__erase") {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on("end", () => {
      try {
        const data = JSON.parse(body);
        const name = safeSplat(data.splat);
        if (!name) { res.writeHead(400).end("the page is not showing a .spz file from the site folder. Open it as ?author&splat=<name>.spz"); return; }
        const stem = stemOf(name);
        // keep the previous marks for this splat as a dated backup (last 60) so a bad save can be undone from the panel
        const cur = path.join(root, eraseFile(name)), bdir = path.join(root, "erase-backups");
        if (fs.existsSync(cur)) {
          const old = fs.readFileSync(cur, "utf8");
          if (old !== JSON.stringify(data, null, 2)) {
            fs.mkdirSync(bdir, { recursive: true });
            fs.writeFileSync(path.join(bdir, "erase-" + stem + "__" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), old);
            const all = fs.readdirSync(bdir).filter((n) => n.startsWith("erase-" + stem + "__") && n.endsWith(".json")).sort(); // named versions ("named-...") are never deleted
            for (const n of all.slice(0, Math.max(0, all.length - 60))) fs.unlinkSync(path.join(bdir, n));
          }
        }
        fs.writeFileSync(cur, JSON.stringify(data, null, 2));
        res.writeHead(200).end("ok");
        queueBake(data, name);
      } catch { res.writeHead(400).end("bad json"); }
    });
    return;
  }
  // author tool: give the saved version a name. A copy of erase.json with the name inside is kept as named-*.json and is never pruned.
  if (req.method === "POST" && url.pathname === "/__erase-name") {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on("end", () => {
      try {
        const { name, splat } = JSON.parse(body), label = String(name || "").trim().slice(0, 80);
        const sp = safeSplat(splat);
        if (!label || !sp) throw new Error("no name");
        const cur = JSON.parse(fs.readFileSync(path.join(root, eraseFile(sp)), "utf8"));
        const bdir = path.join(root, "erase-backups"); fs.mkdirSync(bdir, { recursive: true });
        const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "version";
        fs.writeFileSync(path.join(bdir, "named-" + stemOf(sp) + "__" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + slug + ".json"), JSON.stringify({ ...cur, label }, null, 2));
        res.writeHead(200).end("ok");
      } catch { res.writeHead(400).end("bad request"); }
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/__erase-backups") {
    const bdir = path.join(root, "erase-backups"); let list = [];
    const sp = safeSplat(url.searchParams.get("splat")), pre = sp ? [("erase-" + stemOf(sp) + "__"), ("named-" + stemOf(sp) + "__")] : [];
    try {
      list = fs.readdirSync(bdir).filter((n) => n.endsWith(".json") && pre.some((p) => n.startsWith(p))).sort().reverse().map((name) => {
        let count = 0, label = ""; try { const j = JSON.parse(fs.readFileSync(path.join(bdir, name), "utf8")); count = (j.spheres || []).length; label = String(j.label || ""); } catch {}
        return { name, count, label, time: fs.statSync(path.join(bdir, name)).mtimeMs };
      }).sort((a, b) => b.time - a.time);
    } catch {}
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(list));
    return;
  }
  // author tool: the marks saved for one splat (empty list if it has none yet)
  if (req.method === "GET" && url.pathname === "/__erase-file") {
    const sp = safeSplat(url.searchParams.get("splat"));
    const j = sp ? readJ(eraseFile(sp)) : null;
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(j || { spheres: [] }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/__bake-status") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(bake));
    return;
  }
  // author tool: every edit is written straight to path.json. Only accepted if the file on disk still matches the version the page was built from.
  if (req.method === "POST" && url.pathname === "/__path") {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 5e6) req.destroy(); });
    req.on("end", () => {
      try {
        const { base, data } = JSON.parse(body);
        if (!data || !Array.isArray(data.waypoints)) throw new Error("bad data");
        const target = path.join(root, "path.json");
        if (fs.existsSync(target)) {
          let disk = "";
          try { disk = JSON.stringify(JSON.parse(fs.readFileSync(target, "utf8"))); } catch {}
          if (disk && disk !== base) { res.writeHead(409).end("path.json changed on disk"); return; }
          fs.copyFileSync(target, path.join(root, "path.backup.json"));
        }
        const tmp = target + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
        fs.renameSync(tmp, target);
        res.writeHead(200).end("ok");
      } catch { res.writeHead(400).end("bad json"); }
    });
    return;
  }
  let file = path.join(root, decodeURIComponent(url.pathname));
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!fs.existsSync(file)) { res.writeHead(404).end("not found"); return; }
  const size = fs.statSync(file).size;
  const type = types[path.extname(file).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Cache-Control": "no-store" });
  fs.createReadStream(file).pipe(res);
}).listen(port, () => console.log(`http://localhost:${port}/   (author mode: http://localhost:${port}/?author)`));
