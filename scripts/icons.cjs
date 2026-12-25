// renders scripts/icon.svg into the png sizes the manifest needs
const { chromium } = require("playwright");
const { readFileSync } = require("node:fs");

const svg = readFileSync("scripts/icon.svg", "utf8");
(async () => {
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}svg{width:${size}px;height:${size}px;display:block}</style>${svg}`);
  await page.screenshot({ path: `static/icons/icon-${size}.png`, omitBackground: true });
}
await browser.close();
})();
