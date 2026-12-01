#!/usr/bin/env node
// Launcher of the `millikin` command: checks Node, points the engine at this repository, then loads the
// bundle built by `npm run build:cli` (dist/cli/millikin.mjs). Kept in plain JavaScript so that it runs
// (and explains itself) on any Node version.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [major] = process.versions.node.split(".").map(Number);
if (major < 22) {
  process.stderr.write(`✖ Millikin demande Node.js 22 ou plus récent (node:sqlite) ; celui-ci est ${process.version}.\n  Installe Node 22+ (nvm install 22) ou lance la commande avec un Node récent.\n`);
  process.exit(8);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = path.join(root, "dist", "cli", "millikin.mjs");
if (!fs.existsSync(bundle)) {
  process.stderr.write(`✖ La CLI n'est pas construite : lance « npm run build:cli » dans ${root}.\n`);
  process.exit(8);
}

// The engine reads these when it loads: the repository (default data/ and workspace/) and the data folder.
process.env.MILLIKIN_ROOT ||= root;
const argv = process.argv.slice(2);
const i = argv.findIndex((a) => a === "--data-dir" || a.startsWith("--data-dir="));
if (i >= 0) {
  const value = argv[i].includes("=") ? argv[i].slice(argv[i].indexOf("=") + 1) : argv[i + 1];
  if (value) process.env.MILLIKIN_DATA_DIR = path.resolve(value);
}
globalThis.__millikinProcessLabel = "cli";

// node:sqlite prints an "experimental" warning on some Node versions: keep the output clean.
const emit = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning?.message ?? warning).includes("SQLite")) return;
  return emit.call(process, warning, ...rest);
};

const { main } = await import(pathToFileURL(bundle).href);
const code = await main(argv);
process.stdout.write("", () => process.exit(code));
