import { $, spawn } from "bun";
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe } from "harness";
import * as path from "node:path";
import { createTestBuilder } from "./test_builder";
const TestBuilder = createTestBuilder(import.meta.path);

$.nothrow();
describe("$ argv", async () => {
  for (let i = 0; i < process.argv.length; i++) {
    const element = process.argv[i];
    TestBuilder.command`echo $${{ raw: i }}`
      .exitCode(0)
      .stdout(process.argv[i] + "\n")
      .runAsTest(`$${i} should equal process.argv[${i}]`);
  }
  for (let i = 0; i < process.argv.length; i++) {
    TestBuilder.command`echo ${{ raw: "${" + i + "}" }}`
      .exitCode(0)
      .stdout(process.argv[i] + "\n")
      .runAsTest(`\${${i}} should equal process.argv[${i}]`);
  }

  // The first positional argument that is not set.
  const unset = process.argv.length;
  const forms = `\${0:+set} \${#1} \${1##*.} \${${unset}:-none} \${#${unset}} \${${unset + 10}+set}.`;
  TestBuilder.command`echo ${{ raw: forms }}`
    .exitCode(0)
    .stdout(`set ${[...process.argv[1]].length} ${process.argv[1].split(".").at(-1)} none 0 .\n`)
    .runAsTest("the forms of ${N}");

  TestBuilder.command`echo ${{ raw: `\${${unset}:=word}` }}; echo after`
    .exitCode(1)
    .stderr(`bun: $${unset}: cannot assign in this way\n`)
    .runAsTest("${N:=word} cannot assign");
});

test("$ argv: standalone", async () => {
  const script = path.join(import.meta.dir, "fixtures", "positionals.bun.sh");
  const { stdout, stderr, exited } = spawn({
    cmd: [bunExe(), "run", script, "a", "b", "c"],
    stdout: "pipe",
    stdin: "ignore",
    stderr: "pipe",
    env: bunEnv,
  });

  expect(stderr).toBeDefined();
  const err = await stderr.text();
  expect(err).toBeEmpty();

  expect(stdout).toBeDefined();
  const out = await stdout.text();
  expect(out.split("\n")).toEqual([script, "a", "bb", ""]);
});

test("$ argv: standalone: not enough args", async () => {
  const script = path.join(import.meta.dir, "fixtures", "positionals.bun.sh");
  const { stdout, stderr, exited } = spawn({
    cmd: [bunExe(), "run", script],
    stdout: "pipe",
    stdin: "ignore",
    stderr: "pipe",
    env: bunEnv,
  });

  expect(stderr).toBeDefined();
  const err = await stderr.text();
  expect(err).toBeEmpty();

  expect(stdout).toBeDefined();
  const out = await stdout.text();
  expect(out.split("\n")).toEqual([script, "", "", ""]);
});

test("$ argv: standalone: only 10", async () => {
  const script = path.join(import.meta.dir, "fixtures", "positionals2.bun.sh");
  const { stdout, stderr, exited } = spawn({
    cmd: [bunExe(), "run", script, "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"],
    stdout: "pipe",
    stdin: "ignore",
    stderr: "pipe",
    env: bunEnv,
  });

  expect(stderr).toBeDefined();
  const err = await stderr.text();
  expect(err).toBeEmpty();

  expect(stdout).toBeDefined();
  const out = await stdout.text();
  expect(out.split("\n")).toEqual([script, "a", "bb", "c", "d", "e", "f", "g", "h", "i", "a0", ""]);
});

async function runFixture(name: string, ...args: string[]) {
  const script = path.join(import.meta.dir, "fixtures", name);
  await using proc = spawn({
    cmd: [bunExe(), "run", script, ...args],
    stdout: "pipe",
    stdin: "ignore",
    stderr: "pipe",
    env: bunEnv,
  });
  const [out, err, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { script, out, err, exitCode };
}

test("$ argv: standalone: ${N} and its forms", async () => {
  const args = ["a.tar.gz", "b", "c  d", "d", "e", "f", "g", "h", "i", "jj", "k"];
  const { script, out, err, exitCode } = await runFixture("positionals3.bun.sh", ...args);

  expect(err).toBeEmpty();
  expect(out.split("\n")).toEqual([
    script,
    "a.tar.gz",
    "bb",
    "a.tar.gz0",
    "c  d",
    "a.tar.gz two c  d four",
    "8 a.tar gz 1",
    "jj k 0 2",
    "",
  ]);
  expect(exitCode).toBe(0);
});

test("$ argv: standalone: ${N} and its forms: not enough args, non-ascii", async () => {
  const { script, out, err, exitCode } = await runFixture("positionals3.bun.sh", "キティ.ホワイト", "b");

  expect(err).toBeEmpty();
  expect(out.split("\n")).toEqual([
    script,
    "キティ.ホワイト",
    "bb",
    "キティ.ホワイト0",
    "",
    "キティ.ホワイト two none",
    "8 キティ ホワイト 0",
    "none 0 0",
    "",
  ]);
  expect(exitCode).toBe(0);
});

test("$ argv: standalone: ${1:=word} cannot assign", async () => {
  expect(await runFixture("positionals4.bun.sh")).toMatchObject({
    out: "before\n",
    err: "bun: $1: cannot assign in this way\n",
    exitCode: 1,
  });
  expect(await runFixture("positionals4.bun.sh", "a")).toMatchObject({
    out: "before\na\nafter\n",
    err: "",
    exitCode: 0,
  });
});

test("$ argv: standalone: non-ascii", async () => {
  const script = path.join(import.meta.dir, "fixtures", "positionals2.bun.sh");
  const { stdout, stderr, exited } = spawn({
    cmd: [bunExe(), "run", script, "キ", "テ", "ィ", "・", "ホ", "ワ", "イ", "ト"],
    stdout: "pipe",
    stdin: "ignore",
    stderr: "pipe",
    env: bunEnv,
  });

  expect(stderr).toBeDefined();
  const err = await stderr.text();
  expect(err).toBeEmpty();

  expect(stdout).toBeDefined();
  const out = await stdout.text();
  expect(out.split("\n")).toEqual([script, "キ", "テテ", "ィ", "・", "ホ", "ワ", "イ", "ト", "", "キ0", ""]);
});
