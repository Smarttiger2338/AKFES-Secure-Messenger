// Derive every brand asset from the editable symbol, without running the app.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const brand = join(root, "public/brand");
const symbol = await readFile(join(brand, "akfes-symbol.svg"), "utf8");
const geometry = symbol.slice(symbol.indexOf(">") + 1, symbol.lastIndexOf("</svg>"));
const iconFile = join(brand, "akfes-app-icon.svg");
const icon = await readFile(iconFile, "utf8");
const tile = icon.slice(0, icon.indexOf("  <svg x="));
await writeFile(iconFile, `${tile}  <svg x="152" y="152" width="720" height="720" viewBox="0 0 64 64" fill="none">${geometry}  </svg>\n</svg>\n`);
await writeFile(join(root, "public/favicon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">\n  <rect width="64" height="64" rx="16" fill="#172b42"/>\n  <svg x="7" y="7" width="50" height="50" viewBox="0 0 64 64" fill="none">${geometry}  </svg>\n</svg>\n`);

const temporary = await mkdtemp(join(tmpdir(), "akfes-brand-"));
const tauri = join(root, "node_modules/@tauri-apps/cli/tauri.js");
const renderIcons = (input, ...options) => execFileSync(process.execPath, [tauri, "icon", input, "--output", temporary, ...options], { cwd: root, stdio: "pipe" });
try {
  renderIcons(iconFile);
  const native = join(root, "src-tauri/icons/brand");
  await mkdir(native, { recursive: true });
  for (const extension of ["png", "ico", "icns"]) {
    await copyFile(join(temporary, `icon.${extension}`), join(native, `icon.${extension}`));
  }
  await copyFile(join(temporary, "icon.png"), join(brand, "akfes-icon.png"));

  renderIcons(iconFile, "--png", "192");
  await copyFile(join(temporary, "192x192.png"), join(brand, "akfes-icon-192.png"));

  // Android's launcher can crop the square to different shapes. The opaque
  // tile covers the canvas and the entire mark fits inside the center circle.
  const maskable = join(temporary, "maskable.svg");
  await writeFile(maskable, `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs><linearGradient id="tile" x2=".85" y2="1"><stop stop-color="#243c57"/><stop offset="1" stop-color="#132337"/></linearGradient></defs>
  <rect width="512" height="512" fill="url(#tile)"/>
  <svg x="100" y="100" width="312" height="312" viewBox="0 0 64 64" fill="none">${geometry}  </svg>
</svg>\n`);
  renderIcons(maskable, "--png", "512");
  await copyFile(join(temporary, "512x512.png"), join(brand, "akfes-icon-maskable.png"));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
console.log("AKFES brand assets updated.");
