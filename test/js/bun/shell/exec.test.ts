import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, normalizeBunSnapshot, tmpdirSync } from "harness";
import { join } from "path";
import { createTestBuilder } from "./test_builder";
const TestBuilder = createTestBuilder(import.meta.path);

const BUN = bunExe();

$.nothrow();
describe("bun exec", () => {
  TestBuilder.command`${BUN} exec ${"echo hi!"}`.env(bunEnv).stdout("hi!\n").runAsTest("it works");
  TestBuilder.command`${BUN} exec sldkfjslkdjflksdjflj`
    .env(bunEnv)
    .exitCode(1)
    .stderr("bun: command not found: sldkfjslkdjflksdjflj\n")
    .runAsTest("it works on command fail");

  // Without a POSIX shell (always on Windows), lifecycle scripts and `--filter`
  // run a script as `bun exec --no-env-file <script>`. The command in front of
  // the open quote does not run.
  for (const flags of [[], ["--no-env-file"]]) {
    TestBuilder.command`${BUN} exec ${flags} ${'touch MARKER; echo "start'}`
      .env(bunEnv)
      .ensureTempDir()
      .stdout("")
      .stderr((stderr, dir) =>
        expect(normalizeBunSnapshot(stderr, dir)).toBe(
          "error: Failed to run script <dir>/[eval]: Unclosed double quote",
        ),
      )
      .exitCode(1)
      .doesNotExist("MARKER")
      .runAsTest(["a script that ends inside an open quote is refused", ...flags].join(" "));
  }

  describe("background commands", () => {
    TestBuilder.command`${BUN} exec ${"echo job & wait; echo after"}`
      .env(bunEnv)
      .stdout("job\nafter\n")
      .runAsTest("& and wait");

    TestBuilder.command`${BUN} exec ${"true & echo foreground"}`
      .env(bunEnv)
      .stdout("foreground\n")
      .runAsTest("a job that ends first does not end the script");

    TestBuilder.command`${BUN} exec ${"true & false"}`
      .env(bunEnv)
      .exitCode(1)
      .runAsTest("the exit code is that of the last foreground command");

    TestBuilder.command`${BUN} exec ${"false & true"}`.env(bunEnv).runAsTest("and not that of a job");

    TestBuilder.command`${BUN} exec ${"(until [[ -e go ]]; do true; done; echo job) & echo foreground; touch go"}`
      .ensureTempDir()
      .env(bunEnv)
      .stdout("foreground\njob\n")
      .runAsTest("the script ends after a job that outlives it");

    test("jobs run at the same time", async () => {
      // Answers both requests once both are waiting.
      const waiting: (() => void)[] = [];
      using server = Bun.serve({
        port: 0,
        async fetch() {
          const { promise, resolve } = Promise.withResolvers<void>();
          waiting.push(resolve);
          if (waiting.length === 2) for (const go of waiting) go();
          await promise;
          return new Response("met");
        },
      });
      const meet = `console.log(await (await fetch("http://localhost:${server.port}/")).text())`;
      const command = `${$.escape(BUN)} -e ${$.escape(meet)}`;
      await using proc = Bun.spawn({
        cmd: [BUN, "exec", `${command} & ${command} & wait; echo after`],
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      expect(stdout).toBe("met\nmet\nafter\n");
      expect(exitCode).toBe(0);
    });
  });

  TestBuilder.command`${BUN} exec`
    .env(bunEnv)
    .stdout(
      'Usage: bun exec <script>\n\nExecute a shell script directly from Bun.\n\nNote: If executing this from a shell, make sure to escape the string!\n\nExamples:\n  bun exec "echo hi"\n  bun exec "echo \\"hey friends\\"!"\n',
    )
    .runAsTest("no args prints help text");

  TestBuilder.command`${BUN} exec ${{ raw: Bun.$.escape(`echo 'hi "there bud"'`) }}`
    .stdout('hi "there bud"\n')
    .runAsTest("it works2");

  // The scripts read NONE as not set.
  const paramEnv = { ...bunEnv, NONE: undefined };

  TestBuilder.command`${BUN} exec ${'FOO=bar.tar.gz; echo ${FOO} "${FOO}" ${FOO}baz ${#FOO} ${FOO%.*} ${FOO##*.}'}`
    .env(paramEnv)
    .stdout("bar.tar.gz bar.tar.gz bar.tar.gzbaz 10 bar.tar gz\n")
    .runAsTest("expands ${NAME}, ${#NAME} and the trims");

  TestBuilder.command`${BUN} exec ${'FOO=bar; echo ${FOO:-none} ${NONE:-"a  b"} ${FOO:+set}; echo ${NONE:=made} $NONE'}`
    .env(paramEnv)
    .stdout("bar a  b set\nmade made\n")
    .runAsTest("expands ${NAME<op>word}");

  TestBuilder.command`${BUN} exec ${'echo before; true "${NONE:?need NONE}" && echo RAN; echo after'}`
    .env(paramEnv)
    .stdout("before\n")
    .stderr("bun: NONE: need NONE\n")
    .exitCode(1)
    .runAsTest("${NAME:?word} ends the script when NAME is not set");

  TestBuilder.command`${BUN} exec ${"ENV=${NONE:?} echo cmd; echo after"}`
    .env(paramEnv)
    .stderr("bun: NONE: parameter null or not set\n")
    .exitCode(1)
    .runAsTest("${NAME:?} in an assignment before a command");

  TestBuilder.command`${BUN} exec ${"echo before; echo ${FOO/a/b}; echo after"}`
    .env(paramEnv)
    .stdout("before\n")
    .stderr("bun: ${FOO/a/b}: bad substitution\n")
    .exitCode(1)
    .runAsTest("a form that Bun's shell does not have is a bad substitution");

  // The name of the script in the error is `[eval]` in the working directory.
  TestBuilder.command`${BUN} exec ${"echo before; echo ${NONE:-a"}`
    .env(paramEnv)
    .stderr(stderr =>
      expect(stderr).toMatch(/^error: Failed to run script .*\[eval\]: Unclosed parameter expansion\n$/),
    )
    .exitCode(1)
    .runAsTest("nothing of a script with a ${ and no } runs");

  TestBuilder.command`${BUN} script.sh`
    .file("script.sh", "ENV=${NONE:?need NONE}\necho after\n")
    .env(paramEnv)
    .stderr("bun: NONE: need NONE\n")
    .exitCode(1)
    .runAsTest("${NAME:?word} in an assignment in a .sh file");

  TestBuilder.command`${BUN} script.sh`
    .file("script.sh", 'FOO=bär\necho ${FOO} "${FOO}" ${FOO}baz ${NONE:-é ${FOO:+ü}} ${#FOO} ${FOO%r} ${FOO#*ä}\n')
    .env(paramEnv)
    .stdout("bär bär bärbaz é ü 3 bä r\n")
    .runAsTest("expands ${NAME} and ${NAME<op>word} in a .sh file");

  TestBuilder.command`${BUN} exec ${"cat filename"}`
    .file(
      "filename",
      Array(128 * 1024)
        .fill("a")
        .join(""),
    )
    .env(bunEnv)
    .stdout(
      `${Array(128 * 1024)
        .fill("a")
        .join("")}`,
    )
    .runAsTest("write a lot of data");

  describe("--help works", () => {
    // prettier-ignore
    const programs = [
      // ["cat",    1, "", ""],
      ["touch",  1, "touch: illegal option -- help\n", ""],
      ["mkdir",  1, "mkdir: illegal option -- help\n", ""],
      // ["cd",     1, "cd: no such file or directory: --help\n", ""],
      ["echo",   0, "", "--help\n"],
      ["pwd",    1, "pwd: too many arguments\n", ""],
      // ["which",  1, "--help not found\n", ""],
      ["rm",     1, "rm: illegal option -- -\n", ""],
      ["mv",     1, "mv: illegal option -- -\n", ""],
      ["ls",     1, "ls: illegal option -- -\n", ""],
      ["exit",   1, "exit: numeric argument required\n", ""],
      ["true",   0, "", ""],
      ["false",  1, "", ""],
      // ["yes",    1, "", ""],
      ["seq",    1, "seq: invalid argument\n", ""],
      ["wc",     1, "wc: illegal option -- -\n", ""],
      ["head",   1, "head: illegal option -- -\n", ""],
      ["tail",   1, "tail: illegal option -- -\n", ""],
      ["sort",   2, "sort: illegal option -- -\n", ""],
      ["uniq",   1, "uniq: illegal option -- -\n", ""],
    ] as const;
    for (const [item, exitCode, stderr, stdout] of programs) {
      TestBuilder.command`${BUN} exec ${`${item} --help`}`
        .env(bunEnv)
        .exitCode(exitCode)
        .stderr(stderr)
        .stdout(stdout)
        .runAsTest(item);
    }
  });

  TestBuilder.command`${BUN} exec cd`
    .env(bunEnv)
    .exitCode(0)
    .stderr("")
    .stdout("")
    .runAsTest("cd with no arguments works");

  test("bun works even when not in PATH", async () => {
    // A `bun` without arguments reads its script from a stdin that is not a terminal, so it gets an empty one.
    const val = await $`bun exec 'bun' < ${new Response("")}`.env({ ...bunEnv, PATH: "" }).nothrow();
    expect(val.stderr.toString()).not.toContain("bun: command not found: bun");
    expect(val.stdout.toString()).toContain("Bun is a fast JavaScript runtime");
  });

  test("works with latin1 paths", async () => {
    const tempdir = tmpdirSync();
    const abs = join(tempdir, "Í", "hi");
    await Bun.write(abs, "text");
    const result = await $`${BUN} exec ls`
      .env({ ...(bunEnv as any) })
      .cwd(join(tempdir, "Í"))
      .quiet();
    expect(result.text()).toBe("hi\n");
  });
});
