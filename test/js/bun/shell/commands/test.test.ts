import { $ } from "bun";
import { beforeAll, describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isPosix, isWindows, tempDir, tempDirWithFiles } from "harness";
import { chmodSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { createTestBuilder } from "../test_builder";
const TestBuilder = createTestBuilder(import.meta.path);

// With an empty PATH a command can only be a builtin.
const builtinsOnly = { PATH: "" };

// The files that the expressions below ask about.
const dir = tempDirWithFiles("shell-test-builtin", {
  "file": "content\n",
  "empty": "",
  "script.sh": "#!/bin/sh\n",
  "older": "x",
  "newer": "x",
  "unread": "x",
  "dir/inner": "x",
});

beforeAll(() => {
  utimesSync(join(dir, "older"), 1000, 1000);
  utimesSync(join(dir, "newer"), 2000, 2000);
  // Written after it was last read.
  utimesSync(join(dir, "unread"), 1000, 2000);
  if (isPosix) {
    chmodSync(join(dir, "script.sh"), 0o755);
    symlinkSync("file", join(dir, "link"));
    symlinkSync("missing", join(dir, "dangling"));
  }
});

type Rows = Record<string, number | [number, string]>;
type Table = { name: string; rows: Rows; env?: Record<string, string>; posix?: boolean; bash?: boolean; gnu?: boolean };

// Runs each script and returns `{ script: exit code }`, or `{ script: [exit code, stderr] }` for a script that printed to stderr.
async function run(scripts: string[], env: Record<string, string> = {}): Promise<Rows> {
  const entries = scripts.map(async script => {
    const { exitCode, stdout, stderr } = await $`${{ raw: script }}`
      .cwd(dir)
      .env({ ...builtinsOnly, ...env })
      .nothrow()
      .quiet();
    expect(stdout.toString()).toBe("");
    return [script, stderr.length ? [exitCode, stderr.toString()] : exitCode];
  });
  return Object.fromEntries(await Promise.all(entries));
}

// A test that the builtin answers `rows`. `posix` is for a table that Windows has no files for. The answers are the ones
// of bash 5.2 but in a table with `bash: false`, and a table with `gnu: true` has the exit codes of test(1) of GNU
// coreutils. The last two tests of the file ask the bash and the `[` of the machine.
const tables: Table[] = [];
function table(name: string, rows: Rows, options: Omit<Table, "name" | "rows"> = {}) {
  tables.push({ name, rows, ...options });
  test.skipIf(!!options.posix && !isPosix)(name, async () => {
    expect(await run(Object.keys(rows), options.env)).toEqual(rows);
  });
}

// bash -c 'echo $BASH_VERSION', or "" without a bash.
const bash = Bun.which("bash");
const bashVersion = bash ? Bun.spawnSync({ cmd: [bash, "-c", "echo $BASH_VERSION"] }).stdout.toString() : "";
// "[ (GNU coreutils) 9.7", or "" where `[` is another program or none.
const gnuTest = isPosix ? Bun.which("[") : null;
const gnuVersion = gnuTest ? Bun.spawnSync({ cmd: [gnuTest, "--version"], stderr: "ignore" }).stdout.toString() : "";

describe("test and [", () => {
  test("are builtins", async () => {
    const { stdout, stderr, exitCode } = await $`test -n x && [ -n x ] && echo yes`.env(builtinsOnly).quiet();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("yes\n");
    expect(exitCode).toBe(0);
  });

  table("no expression is false", {
    "test": 1,
    "[ ]": 1,
  });

  table("one argument holds when it is not empty", {
    "test a": 0,
    "[ a ]": 0,
    "[ '' ]": 1,
    '[ "" ]': 1,
    "[ ! ]": 0,
    "[ -f ]": 0,
    "[ -n ]": 0,
    "[ -z ]": 0,
    "[ = ]": 0,
    "[ '(' ]": 0,
    "[ ] ]": 0,
    "[ [ ]": 0,
    '[ "$UNSET" ]': 1,
    "[ $UNSET ]": 1,
  });

  table("strings", {
    "[ -n a ]": 0,
    "[ -n '' ]": 1,
    "[ -z '' ]": 0,
    "[ -z a ]": 1,
    '[ -z "$UNSET" ]': 0,
    '[ -n "$UNSET" ]': 1,
    "[ a = a ]": 0,
    "[ a = b ]": 1,
    "[ a == a ]": 0,
    "[ a == b ]": 1,
    "[ a != b ]": 0,
    "[ a != a ]": 1,
    "[ '' = '' ]": 0,
    // A pattern is not matched: the strings are compared as they are.
    "[ abc = 'a*' ]": 1,
    "[ 'a*' = 'a*' ]": 0,
    // `<` and `>` are redirections unless they are quoted.
    "[ a '<' b ]": 0,
    "[ b '<' a ]": 1,
    "[ a '<' a ]": 1,
    "[ b '>' a ]": 0,
    "[ a \\> b ]": 1,
    "[ B '<' a ]": 0,
    "[ 10 '<' 9 ]": 0,
    '[ "$UNSET" = "" ]': 0,
    "[ -n = -n ]": 0,
    "[ ! = ! ]": 0,
    "[ '(' = ')' ]": 1,
  });

  table("integers", {
    "[ 1 -eq 1 ]": 0,
    "[ 1 -eq 2 ]": 1,
    "[ 1 -ne 2 ]": 0,
    "[ 1 -ne 1 ]": 1,
    "[ 1 -lt 2 ]": 0,
    "[ 2 -lt 1 ]": 1,
    "[ 2 -le 2 ]": 0,
    "[ 3 -le 2 ]": 1,
    "[ 2 -gt 1 ]": 0,
    "[ 1 -gt 2 ]": 1,
    "[ 2 -ge 2 ]": 0,
    "[ 1 -ge 2 ]": 1,
    "[ 10 -gt 9 ]": 0,
    "[ -1 -lt 0 ]": 0,
    "[ +1 -eq 1 ]": 0,
    "[ 007 -eq 7 ]": 0,
    "[ ' 1 ' -eq 1 ]": 0,
    "[ -0 -eq 0 ]": 0,
    "[ -1 -lt -0 ]": 0,
    "[ 9223372036854775807 -gt -9223372036854775808 ]": 0,
    "[ 1 -eq 1 -a 2 -eq 2 ]": 0,
  });

  table(
    "integers of any length, as test(1) of GNU compares them",
    {
      "[ 9223372036854775808 -gt 9223372036854775807 ]": 0,
      "[ 9223372036854775808 -eq 9223372036854775808 ]": 0,
      "[ -9223372036854775809 -lt -9223372036854775808 ]": 0,
      "[ 99999999999999999999 -lt 100000000000000000000 ]": 0,
      "[ 100000000000000000000 -lt 99999999999999999999 ]": 1,
      "[ -100000000000000000000 -lt -99999999999999999999 ]": 0,
      "[ -99999999999999999999 -lt 99999999999999999999 ]": 0,
      "[ 99999999999999999999 -le -99999999999999999999 ]": 1,
      "[ 123456789012345678901234567890 -eq 000123456789012345678901234567890 ]": 0,
      "[ 123456789012345678901234567890 -ne +123456789012345678901234567890 ]": 1,
      "[ 123456789012345678901234567891 -gt 123456789012345678901234567890 ]": 0,
      "[ -000000000000000000000000000000 -eq 0 ]": 0,
      "[ 99999999999999999999x -gt 0 ]": [2, "[: 99999999999999999999x: integer expression expected\n"],
    },
    { bash: false, gnu: true },
  );

  table("an operand that is not an integer is an error", {
    "[ a -eq 1 ]": [2, "[: a: integer expression expected\n"],
    "[ 1 -eq b ]": [2, "[: b: integer expression expected\n"],
    "test a -lt b": [2, "test: a: integer expression expected\n"],
    "[ '' -eq 0 ]": [2, "[: : integer expression expected\n"],
    '[ "$UNSET" -gt 0 ]': [2, "[: : integer expression expected\n"],
    "[ 1.5 -eq 1 ]": [2, "[: 1.5: integer expression expected\n"],
    "[ 0x10 -eq 16 ]": [2, "[: 0x10: integer expression expected\n"],
    "[ 1_000 -eq 1000 ]": [2, "[: 1_000: integer expression expected\n"],
    "[ - -eq 0 ]": [2, "[: -: integer expression expected\n"],
    "[ +-1 -eq 1 ]": [2, "[: +-1: integer expression expected\n"],
    "[ '1 2' -eq 12 ]": [2, "[: 1 2: integer expression expected\n"],
    // Also on the side that does not decide.
    "[ a = b -a x -eq 1 ]": [2, "[: x: integer expression expected\n"],
  });

  table("files", {
    "[ -e file ]": 0,
    "[ -e dir ]": 0,
    "[ -e missing ]": 1,
    "[ -a file ]": 0,
    "[ -a missing ]": 1,
    "[ -f file ]": 0,
    "[ -f dir ]": 1,
    "[ -f missing ]": 1,
    "[ -d dir ]": 0,
    "[ -d dir/ ]": 0,
    "[ -d . ]": 0,
    "[ -d file ]": 1,
    "[ -d missing ]": 1,
    "[ -s file ]": 0,
    "[ -s empty ]": 1,
    "[ -s missing ]": 1,
    "[ -f dir/inner ]": 0,
    "[ -f dir/../file ]": 0,
    "[ -r file ]": 0,
    "[ -w file ]": 0,
    "[ -r missing ]": 1,
    "[ -w missing ]": 1,
    "[ -x missing ]": 1,
    "[ -x dir ]": 0,
    "[ -N unread ]": 0,
    "[ -N older ]": 1,
    "[ -N missing ]": 1,
    "[ -b file ]": 1,
    "[ -c file ]": 1,
    "[ -p file ]": 1,
    "[ -S file ]": 1,
    "[ -u file ]": 1,
    "[ -g file ]": 1,
    "[ -k file ]": 1,
    "[ -O missing ]": 1,
    "[ -G missing ]": 1,
    // An empty operand names no file.
    "[ -e '' ]": 1,
    "[ -d '' ]": 1,
    '[ -f "$UNSET" ]': 1,
    '[ -r "" ]': 1,
    "[ '' -nt file ]": 1,
    "[ file -ot '' ]": 1,
  });

  table("two files", {
    "[ newer -nt older ]": 0,
    "[ older -nt newer ]": 1,
    "[ older -nt older ]": 1,
    "[ older -ot newer ]": 0,
    "[ newer -ot older ]": 1,
    "[ older -ot older ]": 1,
    // A file that is there is newer than one that is not.
    "[ file -nt missing ]": 0,
    "[ missing -nt file ]": 1,
    "[ missing -ot file ]": 0,
    "[ file -ot missing ]": 1,
    "[ missing -nt missing ]": 1,
    "[ missing -ot missing ]": 1,
    "[ file -ef file ]": 0,
    "[ file -ef ./file ]": 0,
    "[ file -ef dir/../file ]": 0,
    "[ file -ef empty ]": 1,
    "[ file -ef missing ]": 1,
    "[ missing -ef missing ]": 1,
  });

  table(
    "permissions, links and devices",
    {
      "[ -x script.sh ]": 0,
      "[ -x file ]": 1,
      "[ -f file/ ]": 1,
      "[ -L link ]": 0,
      "[ -h link ]": 0,
      "[ -L file ]": 1,
      "[ -L missing ]": 1,
      // Only `-L` and `-h` ask about the link itself.
      "[ -L dangling ]": 0,
      "[ -e dangling ]": 1,
      "[ -f link ]": 0,
      "[ -e link ]": 0,
      "[ link -ef file ]": 0,
      "[ -c /dev/null ]": 0,
      "[ -f /dev/null ]": 1,
      "[ -e /dev/null ]": 0,
      "[ -d / ]": 0,
    },
    { posix: true },
  );

  test.skipIf(!isPosix)(
    "-O and -G compare the owner of a file with the user and the group of the process",
    async () => {
      const owns = (path: string) => (statSync(resolve(dir, path)).uid === process.geteuid!() ? 0 : 1);
      const shares = (path: string) => (statSync(resolve(dir, path)).gid === process.getegid!() ? 0 : 1);
      expect(owns("file")).toBe(0);
      const rows = {
        "[ -O file ]": 0,
        "[ -G file ]": shares("file"),
        // The root folder belongs to root.
        "[ -O / ]": owns("/"),
        "[ -G / ]": shares("/"),
      };
      expect(await run(Object.keys(rows))).toEqual(rows);
    },
  );

  test.skipIf(!isPosix)("mode bits and special files", async () => {
    using modes = tempDir("shell-test-builtin-modes", { "setuid": "", "setgid": "", "plain": "", "sticky/x": "" });
    chmodSync(join(String(modes), "setuid"), 0o4755);
    chmodSync(join(String(modes), "setgid"), 0o2755);
    chmodSync(join(String(modes), "sticky"), 0o1777);
    await $`mkfifo ${join(String(modes), "fifo")}`;
    await using server = Bun.listen({ unix: join(String(modes), "sock"), socket: { data() {} } });
    const at = (path: string) => join(String(modes), path);
    const results = {
      [`[ -u ${at("setuid")} ]`]: 0,
      [`[ -u ${at("plain")} ]`]: 1,
      [`[ -g ${at("setgid")} ]`]: 0,
      [`[ -g ${at("plain")} ]`]: 1,
      [`[ -k ${at("sticky")} ]`]: 0,
      [`[ -k ${at("plain")} ]`]: 1,
      [`[ -p ${at("fifo")} ]`]: 0,
      [`[ -f ${at("fifo")} ]`]: 1,
      [`[ -S ${at("sock")} ]`]: 0,
      [`[ -f ${at("sock")} ]`]: 1,
    };
    expect(await run(Object.keys(results))).toEqual(results);
  });

  table("! negates", {
    "[ ! a ]": 1,
    "[ ! '' ]": 0,
    "[ ! -f file ]": 1,
    "[ ! -f missing ]": 0,
    "[ ! -d file ]": 0,
    "[ ! a = a ]": 1,
    "[ ! a = b ]": 0,
    "[ ! 1 -gt 2 ]": 0,
    "[ ! ! a ]": 0,
    "[ ! ! -f file ]": 0,
    "[ ! ! ! -f file ]": 1,
    "[ ! -f file -o -d dir ]": 0,
    "[ ! -f missing -a ! -d missing ]": 0,
  });

  table("-a, -o and parentheses", {
    "[ a -a b ]": 0,
    "[ a -a '' ]": 1,
    "[ '' -o b ]": 0,
    "[ '' -o '' ]": 1,
    "[ -f file -a -d dir ]": 0,
    "[ -f file -a -d file ]": 1,
    "[ -f missing -o -d dir ]": 0,
    "[ -f missing -o -d missing ]": 1,
    "[ a = a -a b = b ]": 0,
    "[ a = a -a b = c ]": 1,
    "[ a = b -o b = b ]": 0,
    // -a binds tighter than -o.
    "[ a = a -o a = b -a a = b ]": 0,
    "[ a = b -a a = b -o a = a ]": 0,
    "[ '(' a = a -o a = b ')' -a a = b ]": 1,
    "[ \\( a = a \\) ]": 0,
    "[ \\( a \\) ]": 0,
    "[ \\( '' \\) ]": 1,
    "[ \\( -f file \\) ]": 0,
    "[ \\( ! -f file \\) -o \\( -d dir \\) ]": 0,
    "[ ! \\( -f file -a -d dir \\) ]": 1,
    "[ \\( \\( a = a \\) \\) -a -n x ]": 0,
    "[ -n a -a -n b -a -n c -a -n d ]": 0,
    "[ -n a -a -n b -a -z c -a -n d ]": 1,
    "[ -z a -o -z b -o -z c -o -n d ]": 0,
  });

  table("what an argument is depends on where it is", {
    // Three arguments with an operator in the middle are that comparison, whatever the sides are.
    "[ -f = -f ]": 0,
    "[ -f = -d ]": 1,
    "[ ! = a ]": 1,
    "[ '(' = '(' ]": 0,
    "[ -a = -a ]": 0,
    "[ -n -a -n ]": 0,
    "[ -n -o '' ]": 0,
    "[ '' -a '' ]": 1,
    "[ '(' -a ')' ]": 0,
    // Two arguments are `!` and a string, or a unary operator and its operand.
    "[ ! -f ]": 1,
    "[ ! '' ]": 0,
    "[ -n -n ]": 0,
    "[ -z -z ]": 1,
    "[ -f -f ]": 1,
    // Four arguments that start with `!` are the other three, negated.
    "[ ! a = a ]": 1,
    "[ ! -f = -f ]": 1,
    "[ ! '' -o '' ]": 0,
    "[ '(' -n a ')' ]": 0,
    "[ '(' ! a ')' ]": 1,
    "[ ! ! ! ! ]": 1,
    // In a longer expression, an operator that nothing follows is a string.
    "[ -f file -a -d ]": 0,
    "[ -n a -a -q ]": 0,
    "[ '' -o -t ]": 0,
    "[ -a -a -a ]": 0,
    "[ -o -o -o ]": 0,
  });

  // Nothing here is a terminal: `$` captures the output, and a file is not one either.
  table("-t asks about a terminal", {
    "[ -t 1 ]": 1,
    "[ -t 2 ]": 1,
    "[ -t ]": 0,
    "[ -t 1 -o a ]": 0,
    "[ ! -t 1 ]": 0,
    "[ -t 99 ]": 1,
    "[ -t -1 ]": 1,
    "[ -t x ]": 1,
    "[ -t 1 ] > out.txt": 1,
    // It takes the argument behind it only if bash reads that as a number.
    "[ -t 9223372036854775808 ]": 1,
    "[ a -o -t 9223372036854775808 ]": [2, "[: too many arguments\n"],
    "[ a -o -t 2 ]": 0,
  });

  test.skipIf(isWindows)("-t holds on a terminal", async () => {
    const script = "[ -t 0 -a -t 1 -a -t 2 ] && echo terminal; [ -t 1 ] > /dev/null || echo redirected; echo done";
    let output = "";
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const proc = Bun.spawn({
      cmd: [bunExe(), "exec", script],
      env: { ...bunEnv, ...builtinsOnly },
      terminal: {
        data(_terminal, chunk: Uint8Array) {
          output += new TextDecoder().decode(chunk);
          if (output.includes("done")) resolve();
        },
      },
    });
    await done;
    await proc.exited;
    proc.terminal?.close();
    expect(output.replaceAll("\r\n", "\n")).toBe("terminal\nredirected\ndone\n");
    expect(proc.exitCode).toBe(0);
  });

  table(
    "-v asks whether a variable is set",
    {
      "[ -v SET ]": 0,
      "[ -v EMPTY ]": 0,
      "[ -v UNSET ]": 1,
      "[ ! -v UNSET ]": 0,
      "X=1; [ -v X ]": 0,
      "export Y=1; [ -v Y ]": 0,
      "Z=1 [ -v Z ]": 0,
      "test -v SET -a -v EMPTY": 0,
      // bash has shell options and name references. Bun Shell has neither.
      "[ -o errexit ]": 1,
      "[ -R SET ]": 1,
    },
    { env: { SET: "1", EMPTY: "" } },
  );

  table("an expression that cannot be read is exit code 2", {
    "[": [2, "[: missing ']'\n"],
    "[ a": [2, "[: missing ']'\n"],
    "[ a = a": [2, "[: missing ']'\n"],
    "[ a ] b": [2, "[: missing ']'\n"],
    "test a ]": [2, "test: a: unary operator expected\n"],
    "[ a b ]": [2, "[: a: unary operator expected\n"],
    "[ -q a ]": [2, "[: -q: unary operator expected\n"],
    "[ a b c ]": [2, "[: b: binary operator expected\n"],
    "[ a -q c ]": [2, "[: -q: binary operator expected\n"],
    "[ a =~ a ]": [2, "[: =~: binary operator expected\n"],
    "[ a = b c ]": [2, "[: too many arguments\n"],
    "[ a b c d e ]": [2, "[: too many arguments\n"],
    "[ a = a -x ]": [2, "[: syntax error: '-x' unexpected\n"],
    "[ a = a -a ]": [2, "[: argument expected\n"],
    "[ a = a -o ]": [2, "[: argument expected\n"],
    "[ a -a b -a ]": [2, "[: argument expected\n"],
    "[ ! ! ! ! ! ]": [2, "[: argument expected\n"],
    "[ a = a -a '(' ]": [2, "[: argument expected\n"],
    "test '(' a = a -a b = b": [2, "test: ')' expected\n"],
    "[ '(' a = a -a b = b ]": [2, "[: ')' expected, found ]\n"],
    "[ '(' a = a b = b ')' ]": [2, "[: ')' expected, found b\n"],
    "[ -n a -a -q b ]": [2, "[: too many arguments\n"],
    "[ 1 -eq 1 -eq 1 ]": [2, "[: syntax error: '-eq' unexpected\n"],
    // An unset variable that is not quoted leaves no argument.
    "[ $UNSET = a ]": [2, "[: =: unary operator expected\n"],
    "[ -n a -a $UNSET = a ]": [2, "[: too many arguments\n"],
  });

  const nested = (depth: number, inner: string) => `[ ${"'(' ".repeat(depth)}${inner}${" ')'".repeat(depth)} ]`;
  const many = 5000;
  table("a long expression", {
    [nested(128, "-f file")]: 0,
    [nested(128, "-f missing")]: 1,
    [`[ ${"! ".repeat(many)}-f file ]`]: 0,
    [`[ ${"! ".repeat(many + 1)}-f file ]`]: 1,
    [`[ ${"-f file -a ".repeat(many)}-d dir ]`]: 0,
    [`[ ${"-f file -a ".repeat(many)}-d file ]`]: 1,
    [`[ ${"-f missing -o ".repeat(many)}-d dir ]`]: 0,
    [`[ ${"-f missing -o ".repeat(many)}-d file ]`]: 1,
  });

  table(
    "parentheses nest 128 deep",
    { [nested(129, "-f file")]: [2, "[: expression recursion level exceeded\n"] },
    { bash: false },
  );

  table(
    "where bash answers in another way",
    {
      // bash takes any argument that starts with a parenthesis for one, if there are three arguments.
      "[ '(x' a ')y' ]": [2, "[: a: binary operator expected\n"],
      "[ '(' a ')y' ]": [2, "[: a: binary operator expected\n"],
      "[ '(' a ')' ]": 0,
      // A number is a positional parameter for the `-v` of bash, and 0 is always set.
      "[ -v 0 ]": 1,
    },
    { bash: false },
  );

  describe("in a script", () => {
    TestBuilder.command`if [ -f package.json ]; then echo yes; else echo no; fi`
      .env(builtinsOnly)
      .ensureTempDir()
      .file("package.json", "{}")
      .stdout("yes\n")
      .runAsTest("if, then");

    TestBuilder.command`if [ -f package.json ]; then echo yes; else echo no; fi`
      .env(builtinsOnly)
      .ensureTempDir()
      .stdout("no\n")
      .runAsTest("if, else");

    TestBuilder.command`[ -d dist ] || mkdir dist; [ -d dist ] && echo made`
      .env(builtinsOnly)
      .ensureTempDir()
      .stdout("made\n")
      .runAsTest("with && and ||");

    TestBuilder.command`i=0; while [ $i -lt 5 ]; do i=$((i + 1)); done; echo $i`
      .env(builtinsOnly)
      .stdout("5\n")
      .runAsTest("the condition of a while loop");

    TestBuilder.command`i=0; until [ $i -ge 3 -o -f stop ]; do i=$((i + 1)); done; echo $i`
      .env(builtinsOnly)
      .ensureTempDir()
      .stdout("3\n")
      .runAsTest("the condition of an until loop");

    TestBuilder.command`for f in a.txt b.txt c.txt; do [ -s $f ] && echo $f; done`
      .env(builtinsOnly)
      .ensureTempDir()
      .file("a.txt", "a")
      .file("b.txt", "")
      .file("c.txt", "c")
      .stdout("a.txt\nc.txt\n")
      .runAsTest("in a for loop");

    TestBuilder.command`mkdir sub; touch sub/here; cd sub; [ -f here ] && echo found; [ -f sub/here ] || echo "not from here"`
      .env(builtinsOnly)
      .ensureTempDir()
      .stdout("found\nnot from here\n")
      .runAsTest("a path is relative to the directory of the shell");

    TestBuilder.command`[ "$(echo abc)" = abc ] && echo same`
      .env(builtinsOnly)
      .stdout("same\n")
      .runAsTest("with a command substitution");

    TestBuilder.command`[ a = a ] | wc -c; echo "x$([ a = b ] || echo false)x"`
      .env(builtinsOnly)
      .stdout("0\nxfalsex\n")
      .runAsTest("in a pipeline and in a command substitution");

    TestBuilder.command`[ a b ] 2> err.txt; [ -s err.txt ] && echo "has an error"`
      .env(builtinsOnly)
      .ensureTempDir()
      .stdout("has an error\n")
      .fileEquals("err.txt", "[: a: unary operator expected\n")
      .runAsTest("the error goes where stderr goes");

    test("with values from JavaScript", async () => {
      const name = "a file with spaces & a 'quote'.txt";
      using files = tempDir("shell-test-builtin-js", { [name]: "x" });
      const results = await Promise.all([
        $`[ -f ${name} ]`.cwd(String(files)).env(builtinsOnly).nothrow().quiet(),
        $`[ -f ${join(String(files), name)} ]`.env(builtinsOnly).nothrow().quiet(),
        $`[ ${"*"} = ${"*"} ]`.cwd(String(files)).env(builtinsOnly).nothrow().quiet(),
        $`[ ${3} -gt ${2} ]`.env(builtinsOnly).nothrow().quiet(),
        $`[ -n ${""} ]`.env(builtinsOnly).nothrow().quiet(),
        $`[ -z ${""} ]`.env(builtinsOnly).nothrow().quiet(),
        $`test ${["-f", name, "-a", "-n", "x"]}`.cwd(String(files)).env(builtinsOnly).nothrow().quiet(),
      ]);
      expect(results.map(result => [result.exitCode, result.stderr.toString()])).toEqual([
        [0, ""],
        [0, ""],
        [0, ""],
        [0, ""],
        [1, ""],
        [0, ""],
        [0, ""],
      ]);
    });

    test("the exit code reaches JavaScript, and 2 throws like any other", async () => {
      expect((await $`[ a = b ]`.env(builtinsOnly).nothrow().quiet()).exitCode).toBe(1);
      const error = await $`[ a b ]`
        .env(builtinsOnly)
        .quiet()
        .throws(true)
        .then(
          () => undefined,
          error => error,
        );
      expect(error).toBeInstanceOf($.ShellError);
      expect({ exitCode: error.exitCode, stderr: error.stderr.toString() }).toEqual({
        exitCode: 2,
        stderr: "[: a: unary operator expected\n",
      });
    });

    test("many at once", async () => {
      const scripts = Array.from({ length: 200 }, (_, i) => `[ -f file -a ${i} -lt 100 -a -d dir ]`);
      const results = await run(scripts);
      expect(Object.values(results)).toEqual(scripts.map((_, i) => (i < 100 ? 0 : 1)));
    });
  });
  // Each script in a bash of its own, eight at a time.
  test.skipIf(!bashVersion.startsWith("5.2."))("the tables are what bash 5.2 answers", async () => {
    const asked = tables.filter(table => table.bash !== false && (isPosix || !table.posix));
    const rows = asked.flatMap(({ rows, env }) => Object.keys(rows).map(script => ({ script, env })));
    const answers: Rows = {};
    const workers = Array.from({ length: 8 }, async () => {
      for (let row = rows.pop(); row; row = rows.pop()) {
        await using proc = Bun.spawn({ cmd: [bash!, "-c", row.script], cwd: dir, env: row.env ?? {}, stderr: "pipe" });
        const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
        // /usr/bin/bash: line 1: [: missing `]'
        const message = stderr.replace(/^.*bash: line \d+: /gm, "").replaceAll("`", "'");
        answers[row.script] = message ? [exitCode, message] : exitCode;
      }
    });
    await Promise.all(workers);
    expect(answers).toEqual(Object.assign({}, ...asked.map(table => table.rows)));
  });

  test.skipIf(!bash || !gnuVersion.includes("GNU coreutils"))(
    "the tables of test(1) of GNU have its exit codes",
    async () => {
      const rows = Object.assign({}, ...tables.filter(table => table.gnu).map(table => table.rows)) as Rows;
      const codes = Object.keys(rows).map(async script => {
        // The program and not the builtin of bash.
        const cmd = [bash!, "-c", script.replace(/^\[ /, `'${gnuTest}' `)];
        await using proc = Bun.spawn({ cmd, cwd: dir, env: {}, stderr: "ignore" });
        return [script, await proc.exited];
      });
      const expected = Object.entries(rows).map(([script, answer]) => [script, [answer].flat()[0]]);
      expect(await Promise.all(codes)).toEqual(expected);
    },
  );
});
