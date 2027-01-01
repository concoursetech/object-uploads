// Changesets sets the version in the package.json at the top of the repository. This script copies
// it to both packages and the lock files. With --check it changes nothing, and fails if one differs.
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

const json = /("name": "object-uploads",\s+"version": ")([^"]*)/g;
const toml = /(\nname = "object-uploads"\nversion = ")([^"]*)/g;
// Each file, where its version is, and how many times.
const files = [
  ["package-lock.json", json, 2],
  ["packages/typescript/package.json", json, 1],
  ["packages/typescript/package-lock.json", json, 2],
  ["packages/python/pyproject.toml", toml, 1],
  ["packages/python/uv.lock", toml, 1],
];

const check = process.argv.includes("--check");
const { version } = JSON.parse(read("package.json"));
// npm and PyPI write other versions, such as prereleases, in different ways.
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`The version must look like 1.2.3, not ${version}`);

for (const [path, pattern, count] of files) {
  const text = read(path);
  const found = [...text.matchAll(pattern)].map((match) => match[2]);
  if (found.length !== count) throw new Error(`${path}: found ${found.length} versions, not ${count}`);
  if (found.every((other) => other === version)) continue;
  if (check) {
    console.error(`${path} has version ${found.join(" and ")}, but package.json has ${version}`);
    process.exitCode = 1;
  } else {
    writeFileSync(new URL(path, root), text.replace(pattern, `$1${version}`));
    console.log(`${path}: ${version}`);
  }
}
