import fs from "node:fs";
import { bakeFile } from "./bake.mjs";
const [src, marksFile, out] = process.argv.slice(2);
const d = JSON.parse(fs.readFileSync(marksFile, "utf8"));
const r = bakeFile({ src, marks: d.spheres, orientation: d.orientation ?? 3, out });
console.log(out, "-", r.removed, "of", r.total, "removed,", r.mb.toFixed(1), "MB");
