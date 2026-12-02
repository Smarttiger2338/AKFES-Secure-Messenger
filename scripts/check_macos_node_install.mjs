// npm's hidden v3 lock describes the platform-specific tree actually installed.
import { existsSync, readFileSync } from "node:fs";

function supportsPlatform(choices, current) {
  if (!choices) return true;
  return !choices.includes("!" + current)
    && (choices.every(choice => choice.startsWith("!")) || choices.includes(current));
}

function matchesInstall() {
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  const wanted = read("package-lock.json");
  const actual = read("node_modules/.package-lock.json");
  if (wanted.lockfileVersion !== 3 || actual.lockfileVersion !== 3) return false;
  for (const [path, metadata] of Object.entries(actual.packages)) {
    const expected = wanted.packages[path];
    if (!expected || expected.version !== metadata.version || expected.integrity !== metadata.integrity
      || expected.link !== metadata.link) return false;
    const manifest = read(path + "/package.json");
    if (!expected.link && manifest.version !== expected.version) return false;
  }
  const root = wanted.packages[""];
  for (const name of Object.keys({ ...root.dependencies, ...root.devDependencies })) {
    const bins = actual.packages["node_modules/" + name]?.bin;
    const commands = typeof bins === "string" ? [name.split("/").at(-1)] : Object.keys(bins || {});
    if (!commands.every(command => existsSync("node_modules/.bin/" + command))) return false;
  }
  return Object.entries(wanted.packages).every(([path, metadata]) =>
    path === "" || Object.hasOwn(actual.packages, path) || (metadata.optional &&
      (!supportsPlatform(metadata.os, process.platform) || !supportsPlatform(metadata.cpu, process.arch))));
}

try {
  process.exitCode = matchesInstall() ? 0 : 1;
} catch {
  process.exitCode = 1;
}
