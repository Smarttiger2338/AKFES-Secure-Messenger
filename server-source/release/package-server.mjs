import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const server = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const web = resolve(server, "../client-source/client/dist");
if (relative(web, realpathSync(web)) !== "") throw new Error("The web output directory cannot be linked.");
const archive = resolve(server, "../AKFES-Server-Release.tar.gz");
const files = new Set(readFileSync(join(server, "release/server-files.txt"), "utf8").trim().split(/\r?\n/));
const manifest = JSON.parse(readFileSync(join(web, ".vite/manifest.json"), "utf8"));
if (!manifest["index.html"]?.isEntry) throw new Error("The production web build is missing its index.html entry.");
for (const chunk of Object.values(manifest)) {
  for (const asset of [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])]) {
    if (!/^assets\/[A-Za-z0-9_./-]+$/.test(asset)) throw new Error("Invalid path in the web build manifest.");
    files.add("web/" + asset);
  }
}

const work = mkdtempSync(join(tmpdir(), "akfes-release-"));
const pending = join(dirname(archive), ".akfes-release-" + randomUUID() + ".tar.gz");
try {
  const entries = new Set();
  for (const path of files) {
    const segments = path.split("/");
    if (segments.some(s => !/^[A-Za-z0-9_.-]+$/.test(s) || s === "." || s === "..")) {
      throw new Error("Invalid path in the release file list.");
    }
    const src = segments[0] === "web" ? join(web, ...segments.slice(1)) : join(server, ...segments);
    if (!lstatSync(src).isFile() || relative(src, realpathSync(src)) !== "") {
      throw new Error("A release input must be a regular file: " + path);
    }
    const dest = join(work, ...segments);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    entries.add(segments[0]);
  }
  const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32/tar.exe") : "tar";
  const metadata = ["--format=ustar", "--numeric-owner"];
  if (process.platform === "darwin") metadata.push("--no-mac-metadata");
  const result = spawnSync(tar, ["-czf", pending, ...metadata, "-C", work, "--", ...entries], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Server archive creation failed.");
  renameSync(pending, archive);
} finally {
  rmSync(work, { recursive: true, force: true });
  rmSync(pending, { force: true });
}
