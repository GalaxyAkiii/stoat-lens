// zips dist for a release
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";

const { version } = JSON.parse(readFileSync("static/manifest.json", "utf8"));
const file = `stoat-lens-${version}.zip`;
rmSync(file, { force: true });
execFileSync("zip", ["-qr", `../${file}`, "."], { cwd: "dist", stdio: "inherit" });
console.log(`Wrote ${file}`);
