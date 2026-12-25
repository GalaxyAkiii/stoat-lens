import { build, context } from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";

const watch = process.argv.includes("--watch");
// --app builds just the panel, as the desktop app's window
const app = process.argv.includes("--app");
const outdir = app ? "dist-app" : "dist";

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
if (app) {
  await cp("static/panel.html", `${outdir}/index.html`);
  await cp("static/panel.css", `${outdir}/panel.css`);
} else {
  await cp("static", outdir, { recursive: true });
}

const entryPoints = app
  ? { panel: "src/panel/panel.ts" }
  : {
      hooks: "src/inject/hooks.ts",
      relay: "src/content/relay.ts",
      sw: "src/background/sw.ts",
      devtools: "src/devtools/devtools.ts",
      panel: "src/panel/panel.ts",
      popup: "src/popup.ts",
      options: "src/options.ts",
    };

const options = {
  entryPoints,
  outdir,
  bundle: true,
  format: "iife",
  target: app ? ["chrome116", "safari16"] : "chrome116",
  sourcemap: watch ? "inline" : false,
  logLevel: "info",
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log("watching, restart if you change anything in static/");
} else {
  await build(options);
}
