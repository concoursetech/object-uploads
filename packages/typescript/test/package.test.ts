import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const { devDependencies } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const sdk = ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner"].map((name) => `${name}@${devDependencies[name]}`);

let packed: string;
let tarball: string;
let paths: string[];

before(async () => {
  packed = await mkdtemp(join(tmpdir(), "object-uploads-pack-"));
  const { stdout } = await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packed], { cwd: root });
  const [result] = JSON.parse(stdout);
  tarball = join(packed, result.filename);
  paths = result.files.map((file: { path: string }) => file.path);
});
after(() => rm(packed, { recursive: true, force: true }));

async function install(t: TestContext, packages: string[]) {
  const folder = await mkdtemp(join(tmpdir(), "object-uploads-use-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, "package.json"), '{ "private": true, "type": "module" }');
  const flags = ["--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"];
  await run("npm", ["install", ...flags, tarball, ...packages], { cwd: folder });
  return {
    evaluate: (code: string) => run(process.execPath, ["--input-type=module", "-e", code], { cwd: folder }),
    async compile(code: string) {
      await writeFile(join(folder, "use.ts"), code);
      const flags = ["--noEmit", "--strict", "--module", "nodenext", "--target", "es2023", "--types", "node"];
      const typeRoots = ["--typeRoots", join(root, "node_modules/@types")];
      await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), ...flags, ...typeRoots, "use.ts"], {
        cwd: folder,
      }).catch((error) => assert.fail(error.stdout));
    },
  };
}

const useMemory = `
  import { createUploads } from "object-uploads";
  import { memoryStore } from "object-uploads/memory";
  import { runConformanceCase, conformanceCases } from "object-uploads/testing";
  const store = memoryStore();
  await runConformanceCase(conformanceCases[0]!, { store, send: store.send });
  await createUploads({ store, types: ["image/png"], maxBytes: 10 }).requestUpload({ type: "image/png", bytes: 1 });
`;
const useS3 = `
  import { S3Client } from "@aws-sdk/client-s3";
  import { createUploads } from "object-uploads";
  import { s3Store } from "object-uploads/s3";
  const client = new S3Client({ region: "us-east-1", credentials: { accessKeyId: "a", secretAccessKey: "b" } });
  const store = s3Store({ client, bucket: "test-bucket" });
  await createUploads({ store, types: ["image/png"], maxBytes: 10 }).requestUpload({ type: "image/png", bytes: 1 });
`;

test("the tarball holds only the built code, the cases and the licence", () => {
  const others = paths.filter((path) => !/^dist\/[a-z0-9-]+\.(js|d\.ts)$/.test(path));
  assert.deepEqual(others.sort(), ["LICENSE", "README.md", "conformance/cases.json", "package.json"]);
});

test("the tarball works without the AWS SDK", { timeout: 120_000 }, async (t) => {
  const { evaluate, compile } = await install(t, []);
  await evaluate(useMemory.replace("]!", "]"));
  await compile(useMemory);
  await assert.rejects(evaluate('await import("object-uploads/s3")'), /Cannot find package '@aws-sdk\/client-s3'/);
});

test("the tarball works with the AWS SDK", { timeout: 120_000 }, async (t) => {
  const { evaluate, compile } = await install(t, sdk);
  await evaluate(useS3);
  await compile(useS3);
});
