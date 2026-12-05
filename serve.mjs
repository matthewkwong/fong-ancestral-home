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
function queueBake(data) { pending = data; if (!baking) runBake(); }
function runBake() {
  baking = true;
  setTimeout(() => {
    const data = pending; pending = null;
    try {
      bake.state = "working"; bake.error = "";
      const cfg = readJ("config.json") || {};
      const name = decodeURIComponent(String(cfg.splat || "").split("?")[0].split("/").pop());
      if (!name.endsWith(".spz") || !fs.existsSync(path.join(root, name))) throw new Error(name + " is not in the site folder");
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
        // keep the previous erase.json as a dated backup (last 60) so a bad save can be undone from the panel
        const cur = path.join(root, "erase.json"), bdir = path.join(root, "erase-backups");
        if (fs.existsSync(cur)) {
          const old = fs.readFileSync(cur, "utf8");
          if (old !== JSON.stringify(data, null, 2)) {
            fs.mkdirSync(bdir, { recursive: true });
            fs.writeFileSync(path.join(bdir, "erase-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), old);
            const all = fs.readdirSync(bdir).filter((n) => n.startsWith("erase-") && n.endsWith(".json")).sort(); // named versions ("named-...") are never deleted
            for (const n of all.slice(0, Math.max(0, all.length - 60))) fs.unlinkSync(path.join(bdir, n));
          }
        }
        fs.writeFileSync(cur, JSON.stringify(data, null, 2));
        res.writeHead(200).end("ok");
        queueBake(data);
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
        const { name } = JSON.parse(body), label = String(name || "").trim().slice(0, 80);
        if (!label) throw new Error("no name");
        const cur = JSON.parse(fs.readFileSync(path.join(root, "erase.json"), "utf8"));
        const bdir = path.join(root, "erase-backups"); fs.mkdirSync(bdir, { recursive: true });
        const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "version";
        fs.writeFileSync(path.join(bdir, "named-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + slug + ".json"), JSON.stringify({ ...cur, label }, null, 2));
        res.writeHead(200).end("ok");
      } catch { res.writeHead(400).end("bad request"); }
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/__erase-backups") {
    const bdir = path.join(root, "erase-backups"); let list = [];
    try {
      list = fs.readdirSync(bdir).filter((n) => n.endsWith(".json")).sort().reverse().map((name) => {
        let count = 0, label = ""; try { const j = JSON.parse(fs.readFileSync(path.join(bdir, name), "utf8")); count = (j.spheres || []).length; label = String(j.label || ""); } catch {}
        return { name, count, label, time: fs.statSync(path.join(bdir, name)).mtimeMs };
      }).sort((a, b) => b.time - a.time);
    } catch {}
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(list));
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
