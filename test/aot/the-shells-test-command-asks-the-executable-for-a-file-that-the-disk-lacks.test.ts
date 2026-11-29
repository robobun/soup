import { expect } from "bun:test";
import { bunEnv, bunExe, isWindows, tempDir } from "harness";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { run } from "./harness/run";
import { test } from "./supported";

// What `test` and `[` answer about `data/a.txt` and `data`, which the executable holds, and about `data/nowhere.txt`, which
// nothing holds. With an empty PATH the two can only be the builtins.
const scripts = [
  "[[ -f data/a.txt ]]",
  "[ -f data/a.txt ]",
  "test -e data/a.txt",
  "[ -s data/a.txt ]",
  "[ -d data ]",
  "[ -d data/a.txt ]",
  "[ -r data/a.txt ]",
  "[ -w data/a.txt ]",
  "[ -x data/a.txt ]",
  "[ -x data ]",
  "[ -L data/a.txt ]",
  "[ -e data/nowhere.txt ]",
  "[ -r data/nowhere.txt ]",
  "[ data/a.txt -nt data/nowhere.txt ]",
  "[ data/nowhere.txt -nt data/a.txt ]",
  "[ data/a.txt -ef data/a.txt ]",
  "[ ! -e data/nowhere.txt -a -f data/a.txt ]",
];

test.skipIf(isWindows)("the shell's test and [ ask the executable for a file that the disk lacks", async () => {
  using dir = tempDir("aot-shell-test-embedded-file", {
    "app/package.json": `{ "name": "server" }`,
    "app/main.mjs": `import keeper from "keeper";
await keeper.run();
`,
    "app/node_modules/keeper/package.json": `{ "name": "keeper", "main": "index.cjs" }`,
    // Reading the file by a path made of the own folder is what makes the build embed it.
    "app/node_modules/keeper/index.cjs": `const fs = require("node:fs"), path = require("node:path");
exports.run = async () => {
  console.log("embedded", fs.readFileSync(path.join(__dirname, "data", "a.txt"), "utf8"));
  for (const script of ${JSON.stringify(scripts)}) {
    const { exitCode, stderr } = await Bun.$\`\${{ raw: script }}\`.cwd(__dirname).env({ PATH: "" }).nothrow().quiet();
    console.log(exitCode, script, stderr.toString());
  }
  const absolute = path.join(__dirname, "data", "a.txt");
  console.log((await Bun.$\`[ -f \${absolute} -a -r \${absolute} ]\`.env({ PATH: "" }).nothrow().quiet()).exitCode, "by an absolute path");
};
`,
    "app/node_modules/keeper/data/a.txt": "first",
  });
  const app = join(String(dir), "app");
  const built = await run([bunExe(), "build", "--compile", "--aot", "./main.mjs", "--outfile", "../built.exe"], app);
  expect({ stderr: built.exitCode ? built.stderr : "", exitCode: built.exitCode }).toEqual({ stderr: "", exitCode: 0 });

  // The folder of the package is there when the executable runs, and nothing is in it.
  renameSync(app, join(String(dir), "away"));
  mkdirSync(join(app, "node_modules", "keeper"), { recursive: true });
  const compiled = await run(["./built.exe"], String(dir), { ...bunEnv, BUN_JSC_crashIfInterpreterIsUsed: "1" });
  expect(compiled).toEqual({
    stdout: `embedded first
0 [[ -f data/a.txt ]] 
0 [ -f data/a.txt ] 
0 test -e data/a.txt 
0 [ -s data/a.txt ] 
0 [ -d data ] 
1 [ -d data/a.txt ] 
0 [ -r data/a.txt ] 
1 [ -w data/a.txt ] 
1 [ -x data/a.txt ] 
0 [ -x data ] 
1 [ -L data/a.txt ] 
1 [ -e data/nowhere.txt ] 
1 [ -r data/nowhere.txt ] 
0 [ data/a.txt -nt data/nowhere.txt ] 
1 [ data/nowhere.txt -nt data/a.txt ] 
0 [ data/a.txt -ef data/a.txt ] 
0 [ ! -e data/nowhere.txt -a -f data/a.txt ] 
0 by an absolute path
`,
    stderr: "",
    exitCode: 0,
  });
});
