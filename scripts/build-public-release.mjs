#!/usr/bin/env node
// Build an isolated public-release tree from an explicit allowlist.
// Usage: node scripts/build-public-release.mjs --out /path/to/open-data-dcp-public
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outFlag = args.indexOf("--out");
if (outFlag < 0 || !args[outFlag + 1]) {
  console.error("Usage: node scripts/build-public-release.mjs --out <directory>");
  process.exit(2);
}
const out = resolve(args[outFlag + 1]);
if (out === root || out.startsWith(root + sep)) {
  console.error("Refusing to write the public release inside the working repo.");
  process.exit(2);
}

const copies = [
  ["README.public.md", "README.md"],
  ["LICENSE", "LICENSE"],
  ["LICENSE-DOCS", "LICENSE-DOCS"],
  ["CONTRIBUTING.md", "CONTRIBUTING.md"],
  ["SECURITY.md", "SECURITY.md"],
  ["CODE_OF_CONDUCT.md", "CODE_OF_CONDUCT.md"],
  ["package.json", "package.json"],
  ["package-lock.json", "package-lock.json"],
  ["wrangler.jsonc", "wrangler.jsonc"],
  [".gitignore", ".gitignore"],
  [".github", ".github"],
  ["public", "public"],
  ["src", "src"],
  ["server", "server"],
  ["scripts", "scripts"],
  ["test", "test"],
  ["data", "data"],
  ["specs/001-open-data-questions/contracts", "specs/001-open-data-questions/contracts"],
];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const [from, to] of copies) {
  const src = join(root, from);
  if (!existsSync(src)) continue;
  cpSync(src, join(out, to), { recursive: true, dereference: false });
}

function walk(dir, base = dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlink refused in public release: ${full}`);
    if (entry.isDirectory()) files.push(...walk(full, base));
    else if (entry.isFile()) files.push(relative(base, full).split(sep).join("/"));
  }
  return files;
}

const files = walk(out).sort();
const forbidden = [
  [/\/home\/[A-Za-z0-9._-]+\//, "host-home path"],
  [/ghp_[A-Za-z0-9]{20,}/, "GitHub token"],
  [/gho_[A-Za-z0-9]{20,}/, "GitHub token"],
  [/BEGIN [A-Z ]*PRIVATE KEY/, "private key"],
  [/BWS_ACCESS_TOKEN/, "secret token"],
  [/cloudflared.*credentials|\.cloudflared\/open-data-dcp|162cbf6a|cfargotunnel\.com/, "tunnel credential/config reference"],
  [/systemctl --user/, "operator service command"],
];
const problems = [];
for (const rel of files) {
  if (rel === "scripts/build-public-release.mjs") continue; // detector definitions, not secrets
  const text = readFileSync(join(out, rel), "utf8");
  for (const [re, label] of forbidden) if (re.test(text)) problems.push(`${rel}: ${label}`);
}
if (problems.length) {
  console.error("Public release guard failed:\n" + problems.slice(0, 30).join("\n"));
  process.exit(1);
}

const digests = {};
for (const rel of files) {
  const bytes = readFileSync(join(out, rel));
  digests[rel] = createHash("sha256").update(bytes).digest("hex");
}
writeFileSync(join(out, "PUBLIC_MANIFEST.json"), JSON.stringify({
  format: "open-data-dcp-public-manifest/1",
  generatedAt: new Date().toISOString(),
  fileCount: files.length,
  files: digests,
}, null, 2) + "\n");

let bytes = 0;
for (const rel of files) bytes += statSync(join(out, rel)).size;
console.log(JSON.stringify({ out, fileCount: files.length, bytes, manifest: "PUBLIC_MANIFEST.json" }, null, 2));
