// Compares the `test` and `[` builtins of Bun Shell with the builtin of bash and with test(1) of GNU coreutils, on
// expressions made of random arguments. It is a tool and not a test: it needs bash 5.2 and GNU coreutils on a POSIX
// system, and 40,000 expressions take a minute or two.
//
//   bun bd test/js/bun/shell/commands/test-differential.ts [expressions] [seed]
//
// Each expression runs three times, in one folder of files: `bash -c 'test "$@"'`, `/usr/bin/test`, and the builtin.
//
// - The builtin has the exit code and the message of bash.
// - Where bash stops at an integer that it refuses and GNU takes (more than 64 bits, or a line end behind it), the
//   builtin has the exit code of GNU, if GNU answers.
//
// The last line counts the expressions on which bash and GNU disagree for another reason, and the builtin is with bash
// on all of them. `apart` is those that both answer: GNU reads `( ! a -o b )` as POSIX reads four arguments, and bash
// and dash negate `a` alone. `gnuAlone` is those that bash refuses, like `( ! )`, which is one argument for GNU.
//
// What is not generated, because the builtin differs from bash there on purpose (test.test.ts has a row for each): an
// argument that starts with a parenthesis and is longer, and `-v` with a number, which is a positional parameter in
// bash.
import { $ } from "bun";
import { tempDirWithFiles } from "harness";
import { spawn } from "node:child_process";
import { chmodSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";

const expressions = Number(process.argv[2] ?? 40_000);
let seed = Number(process.argv[3] ?? 1);
// mulberry32
function random() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];

const dir = tempDirWithFiles("shell-test-differential", {
  "file": "content\n",
  "empty": "",
  "exe": "#!/bin/sh\n",
  "noperm": "x",
  "suid": "x",
  "sgid": "x",
  "older": "x",
  "newer": "x",
  "unread": "x",
  "dir/inner": "x",
  "sticky/inner": "x",
});
chmodSync(join(dir, "exe"), 0o755);
chmodSync(join(dir, "noperm"), 0o000);
chmodSync(join(dir, "suid"), 0o4755);
chmodSync(join(dir, "sgid"), 0o2755);
chmodSync(join(dir, "sticky"), 0o1777);
symlinkSync("file", join(dir, "link"));
symlinkSync("missing", join(dir, "dangling"));
symlinkSync("dir", join(dir, "dirlink"));
utimesSync(join(dir, "older"), 1000, 1000);
utimesSync(join(dir, "newer"), 2000, 2000);
// Written after it was last read.
utimesSync(join(dir, "unread"), 1000, 2000);
await $`mkfifo ${join(dir, "fifo")}`;
using _socket = Bun.listen({ unix: join(dir, "sock"), socket: { data() {} } });

const unary = "abcdefghknoprstuvwxzGLNORS".split("").map(letter => "-" + letter);
const binary = ["=", "==", "!=", "<", ">", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-nt", "-ot", "-ef"];
const operators = ["!", "(", ")", "-a", "-o", "!", "(", ")", "-a", "-o", ...unary, ...binary];
// No name of a shell option of bash is among them, and no single quote: an argument is quoted with them.
const operands = [
  ...["", "a", "b", "abc", "-", "--", "-q", "-xy", "]", "[", "=x", "!x", "SET_VARIABLE", "UNSET_VARIABLE"],
  ...["0", "1", "2", "10", "-1", "+2", "-0", "00012", " 3 ", "3\t", "\n4", "4\n", "\v5", "+", "1_0", "0x10", "1.5"],
  ...["9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809"],
  ...["file", "dir", "missing", "link", "dangling", "dirlink", "empty", "exe", "noperm", "suid", "sgid", "sticky"],
  ...["older", "newer", "unread", "fifo", "sock", "/dev/null", ".", "..", "dir/", "file/", "dir/../file"],
];

function primary(): string[] {
  const kind = random();
  if (kind < 0.2) return [pick(operands)];
  if (kind < 0.6) return [pick(unary), pick(operands)];
  return [pick(operands), pick(binary), pick(operands)];
}
// An expression that is likely to be read.
function expression(depth: number): string[] {
  const kind = random();
  if (depth <= 0 || kind < 0.35) return primary();
  if (kind < 0.5) return ["!", ...expression(depth - 1)];
  if (kind < 0.65) return ["(", ...expression(depth - 1), ")"];
  return [...expression(depth - 1), kind < 0.85 ? "-a" : "-o", ...expression(depth - 1)];
}
// Half of them are that, and half are arguments in any order.
function generate(): string[] {
  if (random() < 0.5) return expression(1 + Math.floor(random() * 4));
  return Array.from({ length: Math.floor(random() * 12) }, () => pick(random() < 0.5 ? operators : operands));
}

type Answer = { code: number; stderr: string };
// For `-v`.
const env = { ...process.env, SET_VARIABLE: "1" };
function program(cmd: string[]): Promise<Answer> {
  return new Promise(resolve => {
    const child = spawn(cmd[0], cmd.slice(1), { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("close", code => resolve({ code: code!, stderr }));
  });
}
const closing = (command: string) => (command === "[" ? ["]"] : []);
async function fromBash(command: string, args: string[]): Promise<Answer> {
  const script = command === "[" ? '[ "$@" ]' : 'test "$@"';
  const { code, stderr } = await program(["bash", "-c", script, "bash", ...args]);
  // bash: line 1: [: missing `]'
  return { code, stderr: stderr.replace(/^bash: line \d+: /gm, "").replaceAll("`", "'") };
}
const fromGnu = (command: string, args: string[]) => program(["/usr/bin/" + command, ...args, ...closing(command)]);
async function fromBuiltin(command: string, args: string[]): Promise<Answer> {
  const script = [command, ...args.map(arg => `'${arg}'`), ...closing(command)].join(" ");
  const { exitCode, stderr } = await $`${{ raw: script }}`
    .cwd(dir)
    .env({ PATH: "", SET_VARIABLE: "1" })
    .nothrow()
    .quiet();
  return { code: exitCode, stderr: stderr.toString() };
}

const isInteger = (arg: string) => /^\s*[-+]?\d+\s*$/.test(arg);
const fitsIn64Bits = (arg: string) => BigInt.asIntN(64, BigInt(arg.trim())) === BigInt(arg.trim());
const beyondBash = (arg: string) => isInteger(arg) && (/\d[\n\v\f\r]/.test(arg) || !fitsIn64Bits(arg));
// [: 9223372036854775808: integer expression expected
const stopsAtInteger = ({ code, stderr }: Answer) =>
  code === 2 && beyondBash(/^(?:test|\[): (.*): integer expression expected\n$/s.exec(stderr)?.[1] ?? "");

const counts = { expressions: 0, asBash: 0, asGnu: 0, unchecked: 0, apart: 0, gnuAlone: 0, differences: 0 };
function differs(from: string, command: string, args: string[], expected: Answer, actual: Answer) {
  counts.differences++;
  console.log(`${command} ${JSON.stringify(args)}`);
  console.log(`  ${from}: ${expected.code} ${JSON.stringify(expected.stderr)}`);
  console.log(`  builtin: ${actual.code} ${JSON.stringify(actual.stderr)}`);
}

const queue = Array.from({ length: expressions }, generate);
// Every operator with every operand, which chance may miss.
for (const operator of unary) for (const operand of operands) queue.push([operator, operand]);
const rights = ["", "a", "1", "9223372036854775808", "file", "link", "older", "newer", "missing"];
for (const operator of binary)
  for (const left of operands) for (const right of rights) queue.push([left, operator, right]);

async function worker() {
  for (let args = queue.pop(); args; args = queue.pop()) {
    if (args.some((arg, at) => args[at - 1] === "-v" && isInteger(arg))) continue;
    const command = pick(["test", "["]);
    const [bash, gnu, builtin] = await Promise.all([
      fromBash(command, args),
      fromGnu(command, args),
      fromBuiltin(command, args),
    ]);
    counts.expressions++;
    if (!stopsAtInteger(bash)) {
      counts.asBash++;
      if (bash.code !== builtin.code || bash.stderr !== builtin.stderr) differs("bash", command, args, bash, builtin);
      if (gnu.code < 2 && bash.code < 2 && gnu.code !== bash.code) counts.apart++;
      if (gnu.code < 2 && bash.code === 2) counts.gnuAlone++;
    } else if (gnu.code < 2) {
      counts.asGnu++;
      if (gnu.code !== builtin.code) differs("GNU", command, args, gnu, builtin);
    } else {
      counts.unchecked++;
    }
  }
}
await Promise.all(Array.from({ length: 8 }, worker));
console.log(counts);
process.exit(counts.differences ? 1 : 0);
