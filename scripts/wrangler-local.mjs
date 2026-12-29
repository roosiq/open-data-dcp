#!/usr/bin/env node
// Resolve a Wrangler binary the way a plain shell would, instead of letting
// npm's prepended ancestor node_modules/.bin directories shadow the installed
// Wrangler with an older parent workspace copy.
//
// Resolution order:
//   1. This project's own node_modules/.bin/wrangler, if present.
//   2. The wrangler sibling of npm_node_execpath (the node binary npm used).
//   3. The original PATH, with npm-injected ancestor node_modules/.bin removed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");
const isWindows = process.platform === "win32";
const binName = isWindows ? "wrangler.cmd" : "wrangler";

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function ancestorBinDirs(root) {
  const dirs = new Set();
  let current = path.resolve(root);
  for (;;) {
    dirs.add(path.join(current, "node_modules", ".bin"));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function resolveWrangler() {
  const local = path.join(projectRoot, "node_modules", ".bin", binName);
  if (isFile(local)) return local;

  const nodeExec = process.env.npm_node_execpath;
  if (nodeExec) {
    const sibling = path.join(path.dirname(nodeExec), binName);
    if (isFile(sibling)) return sibling;
  }

  const injected = ancestorBinDirs(projectRoot);
  const originalPath = (process.env.PATH || "")
    .split(path.delimiter)
    .filter((entry) => entry && !injected.has(path.resolve(entry)));
  for (const dir of originalPath) {
    const candidate = path.join(dir, binName);
    if (isFile(candidate)) return candidate;
  }

  return null;
}

const wrangler = resolveWrangler();
if (!wrangler) {
  process.stderr.write(
    "wrangler-local: no wrangler executable found in project node_modules, " +
      "npm_node_execpath sibling, or PATH\n",
  );
  process.exit(127);
}

const child = spawn(wrangler, process.argv.slice(2), {
  stdio: "inherit",
  env: process.env,
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on("error", (error) => {
  process.stderr.write(`wrangler-local: failed to run ${wrangler}: ${error.message}\n`);
  process.exit(127);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
