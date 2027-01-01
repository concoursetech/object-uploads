import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const files = [
  "package.json",
  "package-lock.json",
  "packages/typescript/package.json",
  "packages/typescript/package-lock.json",
  "packages/python/pyproject.toml",
  "packages/python/uv.lock",
];

// A copy of the real files, with another version at the top, as Changesets leaves them.
function copy(t, version) {
  const folder = mkdtempSync(join(tmpdir(), "object-uploads-version-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const path of [...files, "scripts/version.mjs"]) {
    cpSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), join(folder, path));
  }
  const read = () => files.map((path) => readFileSync(join(folder, path), "utf8"));
  const before = read();
  const old = JSON.parse(before[0]).version;
  writeFileSync(join(folder, "package.json"), before[0].replace(`"version": "${old}"`, `"version": "${version}"`));
  const run = (...args) => spawnSync(process.execPath, [join(folder, "scripts/version.mjs"), ...args], { encoding: "utf8" });
  return { old, before, read, run };
}

test("the version goes to both packages and the lock files, and nothing else changes", (t) => {
  const { old, before, read, run } = copy(t, "98.76.54");
  assert.equal(run().status, 0);
  const after = read();
  const count = (text) => text.split("98.76.54").length - 1;
  assert.deepEqual(after.map(count), [1, 2, 1, 2, 1, 1]);
  assert.deepEqual(after.map((text) => text.replaceAll("98.76.54", old)), before);
  assert.equal(run("--check").status, 0);
});

test("--check fails on a different version and changes nothing", (t) => {
  const { read, run } = copy(t, "98.76.54");
  const before = read();
  const { status, stderr } = run("--check");
  assert.equal(status, 1);
  for (const path of files.slice(1)) assert.match(stderr, new RegExp(`^${path} has version`, "m"));
  assert.deepEqual(read(), before);
});

test("a prerelease is refused", (t) => {
  const { read, run } = copy(t, "98.76.54-beta.0");
  const before = read();
  assert.equal(run().status, 1);
  assert.deepEqual(read(), before);
});
