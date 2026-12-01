import { expect } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { run } from "./harness/run";
import { test } from "./supported";

// The `dataurl` and `base64` loaders make a string of a file: the build of a compiled program makes it, and plain `bun` makes
// it when the file is loaded. Both have to make the same one, however the loader is named and however the module is reached.
const svg = `<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#f00"/></svg>`;

test("a compiled program holds the data: URL and the base64 that plain bun makes of a file", async () => {
  using dir = tempDir("aot-dataurl-base64", {
    "app/package.json": `{ "name": "app", "type": "module" }`,
    "app/main.ts": `import url from "./hello.txt" with { type: "dataurl" };
import base64 from "./pixel.png" with { type: "base64" };
import * as all from "./logo.svg" with { type: "dataurl" };
import mapped from "./mapped.dat";
import emptyUrl from "./empty.txt" with { type: "dataurl" };
import emptyBase64 from "./empty.bin" with { type: "base64" };
import blank from "./blank.txt" with { type: "dataurl" };
const later = await import("./later.txt", { with: { type: "base64" } });
for (const value of [url, base64, Object.keys(all), all.default, mapped, emptyUrl, emptyBase64, blank, Object.keys(later), later.default])
  console.log(JSON.stringify(value));
`,
    "app/hello.txt": "hello #1\n",
    "app/pixel.png": Buffer.from("89504e470d0a1a0a", "hex"),
    "app/logo.svg": svg,
    "app/mapped.dat": Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]),
    "app/empty.txt": "",
    "app/empty.bin": "",
    "app/blank.txt": " \n",
    "app/later.txt": "later",
  });
  const app = join(String(dir), "app");
  const flags = ["--loader", ".dat:base64"];
  const [plain, built] = await Promise.all([
    run([bunExe(), ...flags, "./main.ts"], app),
    run([bunExe(), "build", "--compile", "--aot", ...flags, "./main.ts", "--outfile", "../built.exe"], app),
  ]);
  expect({ stderr: built.exitCode ? built.stderr : "", exitCode: built.exitCode }).toEqual({ stderr: "", exitCode: 0 });

  // The strings are in the executable: it runs where the files are not.
  renameSync(app, join(String(dir), "away"));
  const compiled = await run(["./built.exe"], String(dir), bunEnv);
  expect(compiled).toEqual({
    stdout: `"data:text/plain;charset=utf-8,hello %231%0A"
"iVBORw0KGgo="
["__esModule","default"]
${JSON.stringify("data:image/svg+xml," + svg.replace("#", "%23"))}
"77u/aGk="
"data:text/plain;charset=utf-8,"
""
"data:text/plain;charset=utf-8, %0A"
["__esModule","default"]
"bGF0ZXI="
`,
    stderr: "",
    exitCode: 0,
  });
  expect(plain).toEqual(compiled);
});

// A computed import asks the executable for the module of the type that the import names. The folder has a file that
// the pattern does not name, so the executable cannot take the one file that it holds for the answer.
test("a computed import with one of the two types finds its module in a compiled program", async () => {
  using dir = tempDir("aot-dataurl-base64-computed", {
    "app/package.json": `{ "name": "app", "type": "module" }`,
    "app/main.ts": `const name = process.argv[2] ?? "none";
const url = await import("./data/" + name + "-a.txt", { with: { type: "dataurl" } });
const base64 = await import("./data/" + name + "-b.txt", { with: { type: "base64" } });
console.log(url.default, base64.default);
`,
    "app/data/one-a.txt": "a#1",
    "app/data/one-b.txt": "b",
    "app/data/sibling.json": "{}",
  });
  const app = join(String(dir), "app");
  const [plain, built] = await Promise.all([
    run([bunExe(), "./main.ts", "one"], app),
    run([bunExe(), "build", "--compile", "--aot", "./main.ts", "--outfile", "../built.exe"], app),
  ]);
  expect({ stderr: built.exitCode ? built.stderr : "", exitCode: built.exitCode }).toEqual({ stderr: "", exitCode: 0 });

  renameSync(app, join(String(dir), "away"));
  const compiled = await run(["./built.exe", "one"], String(dir), bunEnv);
  expect(compiled).toEqual({ stdout: "data:text/plain;charset=utf-8,a%231 Yg==\n", stderr: "", exitCode: 0 });
  expect(plain).toEqual(compiled);
});
