/**
 * Portions of these tests are derived from the [deno_task_shell](https://github.com/denoland/deno_task_shell/) tests, which are developed and maintained by the Deno authors.
 * Copyright 2018-2023 the Deno authors.
 *
 * This code is licensed under the MIT License: https://opensource.org/licenses/MIT
 */
import { $ } from "bun";
import { afterAll, beforeAll, describe, expect, it, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, realpathSync, symlinkSync, utimesSync } from "fs";
import { mkdir, rm, stat } from "fs/promises";
import {
  bunExe,
  isLinux,
  isPosix,
  isRoot,
  isWindows,
  rss,
  runWithErrorPromise,
  tempDir,
  tempDirWithFiles,
  tmpdirSync,
} from "harness";
import { basename, dirname, join, sep } from "path";
import { TestRegistry } from "registry";
import { createTestBuilder, sortedShellOutput } from "./util";
const TestBuilder = createTestBuilder(import.meta.path);

afterAll(() => console.error("After all RSS", rss() / 1024 / 1024));
beforeAll(() => console.error("Before all RSS", rss() / 1024 / 1024));

export const bunEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GITHUB_ACTIONS: "false",
  BUN_DEBUG_QUIET_LOGS: "1",
  NO_COLOR: "1",
  FORCE_COLOR: undefined,
  TZ: "Etc/UTC",
  CI: "1",
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  BUN_FEATURE_FLAG_INTERNAL_FOR_TESTING: "1",
  BUN_GARBAGE_COLLECTOR_LEVEL: process.env.BUN_GARBAGE_COLLECTOR_LEVEL || "0",
  // windows doesn't set this, but we do to match posix compatibility
  PWD: (process.env.PWD || process.cwd()).replaceAll("\\", "/"),
};

// The parameter expansion tests read these names as not set.
const notSet = ["A", "B", "BAR", "C", "FOO", "NONE", "U", "V", "W"];
for (const name of Object.keys(bunEnv)) {
  if (notSet.includes(name) || name.startsWith("SHELL_TEST_")) delete bunEnv[name];
}

$.env(bunEnv);
$.cwd(process.cwd().replaceAll("\\", "/"));
$.nothrow();

let temp_dir: string;
const temp_files = ["foo.txt", "lmao.ts"];
beforeAll(async () => {
  $.nothrow();
  temp_dir = tmpdirSync();
  await mkdir(temp_dir, { recursive: true });

  for (const file of temp_files) {
    const writer = Bun.file(join(temp_dir, file)).writer();
    writer.write("foo");
    writer.end();
  }
});

afterAll(async () => {
  await rm(temp_dir, { force: true, recursive: true });
});

const BUN = bunExe();
// For `bun -e <this> -- <arguments>`: prints the arguments as JSON, so a test sees where each one ends.
const printArgs = "console.log(JSON.stringify(process.argv.slice(1)))";

describe("bunshell", () => {
  describe("exit codes", async () => {
    const failing_cmds = [
      process.platform === "win32" ? "cat ldkfjsldf" : null,
      "touch -alskdjfakjfhasjfh",
      "mkdir",
      "export",
      "cd lskfjlsdkjf",
      process.platform !== "win32" ? "echo hi > /dev/full" : null,
      "pwd sldfkj sfks jdflks flksd f",
      "which",
      "rm lskdjfskldjfksdjflkjsldfj",
      "mv lskdjflskdjf lskdjflskjdlf",
      "ls lksdjflksdjf",
      "exit sldkfj sdjf ls f",
      // "true",
      // "false",
      // "yes",
      // "seq",
      "dirname",
      "basename",
      "cp ksdjflksjdfks lkjsdflksjdfl",
    ];

    failing_cmds.forEach(cmdstr =>
      !!cmdstr
        ? TestBuilder.command`${{ raw: cmdstr }}`
            .exitCode(c => c !== 0)
            .stdout(() => {})
            .stderr(() => {})
            .runAsTest(cmdstr)
        : "",
    );
  });

  describe("concurrency", () => {
    test("writing to stdout", async () => {
      await Promise.all([
        TestBuilder.command`echo 1`.stdout("1\n").run(),
        TestBuilder.command`echo 2`.stdout("2\n").run(),
        TestBuilder.command`echo 3`.stdout("3\n").run(),
      ]);
    });
  });
  describe("js_obj_test", async () => {
    function runTest(name: string, builder: InstanceType<typeof TestBuilder>) {
      test(`js_obj_test_name_${name}`, async () => {
        await builder.run();
      });
    }

    runTest("number", TestBuilder.command`echo ${1}`.stdout("1\n"));
    runTest("String", TestBuilder.command`echo ${new String("1")}`.stdout("1\n"));
    runTest("bool", TestBuilder.command`echo ${true}`.stdout("true\n"));
    runTest("null", TestBuilder.command`echo ${null}`.stdout("null\n"));
    runTest("undefined", TestBuilder.command`echo ${undefined}`.stdout("undefined\n"));
    runTest("Date", TestBuilder.command`echo hello ${new Date()}`.stdout(`hello ${new Date().toString()}\n`));
    runTest("BigInt", TestBuilder.command`echo ${BigInt((2 ^ 52) - 1)}`.stdout(`${BigInt((2 ^ 52) - 1)}\n`));
    runTest("Array", TestBuilder.command`echo ${[1, 2, 3]}`.stdout(`1 2 3\n`));

    test("flattens nested template arrays up to the depth limit", async () => {
      let nested: any = "x";
      for (let i = 0; i < 100; i++) nested = [nested];
      const { stdout } = await $`echo ${nested}`;
      expect(stdout.toString()).toEqual("x\n");
      expect(() => $`echo ${[nested]}`).toThrow(
        "Shell script template arrays cannot be nested more than 100 levels deep",
      );
    });

    test("rejects template arrays nested past the depth limit", () => {
      let nested: any = "x";
      for (let i = 0; i < 101; i++) nested = [nested];
      expect(() => $`echo ${nested}`).toThrow(
        "Shell script template arrays cannot be nested more than 100 levels deep",
      );
    });
  });

  describe("escape", async () => {
    function escapeTest(strToEscape: string, expected: string = strToEscape) {
      test(strToEscape, async () => {
        const { stdout } = await $`echo ${strToEscape}`;
        expect(stdout.toString()).toEqual(`${strToEscape}\n`);
        expect($.escape(strToEscape)).toEqual(expected);
      });
    }

    escapeTest("1 2 3", '"1 2 3"');
    escapeTest("nice\nlmao", '"nice\nlmao"');
    escapeTest(`lol $NICE`, `"lol \\$NICE"`);
    escapeTest(
      `"hello" "lol" "nice"lkasjf;jdfla<>SKDJFLKSF`,
      `"\\"hello\\" \\"lol\\" \\"nice\\"lkasjf;jdfla<>SKDJFLKSF"`,
    );
    escapeTest("✔", "✔");
    escapeTest("lmao=✔", '"lmao=✔"');
    escapeTest("元気かい、兄弟", "元気かい、兄弟");
    escapeTest("d元気かい、兄弟", "d元気かい、兄弟");
    // Strings made only of U+0000-U+00FF code points use JSC's 8-bit (Latin-1)
    // storage; quoting must re-encode those code units to UTF-8, not copy the
    // raw bytes, or every one of them becomes U+FFFD.
    escapeTest("é");
    escapeTest("é;", '"é;"');
    escapeTest("ü;id", '"ü;id"');
    escapeTest("café && ok", '"café && ok"');
    escapeTest("\u0080;\u00ff", '"\u0080;\u00ff"');

    test.each(["é;", "ü;id", "café && ok", "\u0080;\u00ff"])(
      "latin-1 value %p survives $.escape + {raw:} round trip",
      async value => {
        const escaped = $.escape(value);
        expect(escaped).not.toInclude("\uFFFD");
        const { stdout } = await $`echo ${{ raw: escaped }}`;
        expect(stdout.toString()).toEqual(`${value}\n`);
      },
    );

    test("$.escape of an empty string is an empty shell word", async () => {
      expect($.escape("")).toBe('""');
      // `{ raw: $.escape(v) }` must contribute exactly one argv entry, even for "".
      const { stdout } = await $`echo a ${{ raw: $.escape("") }} b`;
      expect(stdout.toString()).toEqual("a  b\n");
    });

    test("$.escape converts its argument to a string, also when there is nothing to escape", () => {
      expect($.escape(1 as any)).toBe('"1"');
      expect($.escape({ toString: () => "a b" } as any)).toBe('"a b"');
      expect($.escape({ toString: () => "plain" } as any)).toBe("plain");
      expect($.escape({ toString: () => "é\u65e5" } as any)).toBe("é\u65e5");
      expect($.escape(new String("plain") as any)).toBe("plain");
      expect([true, null, undefined, NaN].map(value => $.escape(value as any))).toEqual([
        "true",
        "null",
        "undefined",
        "NaN",
      ]);
      // @ts-expect-error
      expect($.escape()).toBe("undefined");
      // A lone surrogate has no UTF-8, so what needs no escaping does not go through it.
      expect($.escape("\ud800")).toBe("\ud800");
      expect($.escape(new String("a\ud800") as any)).toBe("a\ud800");
      expect(() => $.escape(Symbol() as any)).toThrow(
        expect.objectContaining({ name: "TypeError", message: "Cannot convert a symbol to a string" }),
      );
    });

    test("quotes values containing a tab, carriage return, or question mark", async () => {
      expect($.escape("a\tb")).toEqual('"a\tb"');
      expect($.escape("a\rb")).toEqual('"a\rb"');
      expect($.escape("a?b")).toEqual('"a?b"');
      const { stdout } = await $`echo ${"a\tb"} ${"a?b"}`;
      expect(stdout.toString()).toEqual("a\tb a?b\n");
    });

    test("escaped values containing interpolation marker bytes stay literal data", async () => {
      // Interpolated values that need escaping are stored out-of-band and
      // referenced from the script source via an internal `\x08__bunstr_N`
      // marker. A value passed through $.escape() and embedded with `{raw:}`
      // must never be re-interpreted as one of those references, otherwise it
      // would be replaced with a *different* interpolation's value.
      const secret = "name=top-secret-value";
      const hostile = "\x08__bunstr_0";
      const escaped = $.escape(hostile);
      // The escaped form must not contain the bare marker prefix the lexer resolves.
      expect(escaped).not.toContain("\x08__bunstr_");

      const { stdout } = await $`echo ${{ raw: escaped }} ${secret}`;
      expect(stdout.toString()).toEqual(`${hostile} ${secret}\n`);

      // A normal value still round-trips through $.escape() + {raw:}.
      const { stdout: ok } = await $`echo ${{ raw: $.escape("hello world") }}`;
      expect(ok.toString()).toEqual("hello world\n");
    });

    describe("wrapped in quotes", async () => {
      const url = "http://www.example.com?candy_name=M&M";
      TestBuilder.command`echo url="${url}"`.stdout(`url=${url}\n`).runAsTest("double quotes");
      TestBuilder.command`echo url='${url}'`.stdout(`url=${url}\n`).runAsTest("single quotes");
      TestBuilder.command`echo url=${url}`.stdout(`url=${url}\n`).runAsTest("no quotes");
    });

    describe("escape var", async () => {
      const shellvar = "$FOO";
      TestBuilder.command`FOO=bar && echo "${shellvar}"`.stdout(`$FOO\n`).runAsTest("double quotes");
      TestBuilder.command`FOO=bar && echo '${shellvar}'`.stdout(`$FOO\n`).runAsTest("single quotes");
      TestBuilder.command`FOO=bar && echo ${shellvar}`.stdout(`$FOO\n`).runAsTest("no quotes");
    });

    describe("interpolated value after a literal $ stays literal", async () => {
      const name = "FOO";
      TestBuilder.command`FOO=bar && echo $${name}`.stdout(`$FOO\n`).runAsTest("no quotes");
      TestBuilder.command`FOO=bar && echo "$${name}"`.stdout(`$FOO\n`).runAsTest("double quotes");
      TestBuilder.command`FOO=bar && echo a$${name}b`.stdout(`a$FOOb\n`).runAsTest("inside a word");

      test("does not extend a preceding variable name", async () => {
        const { stdout, stderr, exitCode } = await $`FOOBAR=long && FOO=short && echo $FOO${"BAR"}`.env({ ...bunEnv });
        expect(stderr.toString()).toBe("");
        expect(stdout.toString()).toBe("shortBAR\n");
        expect(exitCode).toBe(0);
      });

      test("does not name a variable from the environment", async () => {
        const { stdout, stderr, exitCode } = await $`echo $${"SHELL_TEST_SECRET"}`.env({
          ...bunEnv,
          SHELL_TEST_SECRET: "hunter2",
        });
        expect(stderr.toString()).toBe("");
        expect(stdout.toString()).toBe("$SHELL_TEST_SECRET\n");
        expect(exitCode).toBe(0);
      });
    });

    // The first `${FOO}` of each script is written in the shell source and
    // expands. The second one gets its name, or the end of its name, from an
    // interpolated value and stays text.
    describe("interpolated value after a literal ${ stays literal", () => {
      const source = { raw: "${FOO}" };
      const open = { raw: "${" };
      const name = "FOO";
      TestBuilder.command`FOO=bar && echo ${source} ${open}${name}}`.stdout("bar ${FOO}\n").runAsTest("no quotes");
      TestBuilder.command`FOO=bar && echo "${source} ${open}${name}}"`
        .stdout("bar ${FOO}\n")
        .runAsTest("double quotes");
      TestBuilder.command`FOO=bar && echo ${source} a${open}${name}}b`
        .stdout("bar a${FOO}b\n")
        .runAsTest("inside a word");
      TestBuilder.command`FOO=bar && echo ${source} ${open}${1}}`.stdout("bar ${1}\n").runAsTest("a number");
      TestBuilder.command`FOO=bar && echo ${source} ${open}${["FOO"]}}`.stdout("bar ${FOO}\n").runAsTest("an array");
      TestBuilder.command`FOO=bar && echo ${source} ${open}${{ toString: () => "FOO" }}}`
        .stdout("bar ${FOO}\n")
        .runAsTest("an object with toString");
      TestBuilder.command`FOO=bar && echo ${source} ${open}${Bun.file("FOO")}}`
        .stdout("bar ${FOO}\n")
        .runAsTest("a Bun.file path");
      TestBuilder.command`FOOBAR=long && FOO=short && echo ${source} ${{ raw: "${FOO" }}${Bun.file("BAR")}}`
        .stdout("short ${FOOBAR}\n")
        .runAsTest("a Bun.file path that would complete a name");
      TestBuilder.command`FOO=bar && echo ${source} ${{ raw: "${FOO" }}${":-other"}} ${{ raw: "${NONE:" }}${"-other"}}`
        .stdout("bar ${FOO:-other} ${NONE:-other}\n")
        .runAsTest("a value that would be the operator");
      TestBuilder.command`FOO=bar && echo ${source} ${{ raw: "${#" }}${name}} ${{ raw: "${FOO" }}${"%r"}}`
        .stdout("bar ${#FOO} ${FOO%r}\n")
        .runAsTest("a value that would be the name of a length or the operator of a trim");
      // A `${` with a backslash of its own is text, and one behind two backslashes is a form: what is behind it
      // comes by reference in the second case only, and names nothing in either.
      TestBuilder.command`FOOBAR=long && echo ${{ raw: "\\${FOO" }}${"BAR"}} ${{ raw: "\\${" }}${"FOOBAR"}}`
        .stdout("${FOOBAR} ${FOOBAR}\n")
        .runAsTest("behind an escaped ${");
      TestBuilder.command`FOOBAR=long && echo ${{ raw: "\\\\${FOO" }}${"BAR"}} ${{ raw: "\\\\${" }}${"FOOBAR"}}`
        .stdout("\\${FOOBAR} \\${FOOBAR}\n")
        .runAsTest("behind two backslashes and a ${");
      TestBuilder.command`FOOBAR=long && echo ${{ raw: "\\\\\\\\${FOO" }}${"BAR"}}`
        .stdout("\\\\${FOOBAR}\n")
        .runAsTest("behind four backslashes and a ${");
      // A backslash-newline breaks the word today, so this prints `$ {FOO}`.
      TestBuilder.command`FOO=bar && echo ${source} ${{ raw: "$\\\n{" }}${name}}`
        .stdout(stdout => expect(stdout.replace("$ {", "${")).toBe("bar ${FOO}\n"))
        .runAsTest("after a line continuation between $ and {");

      test("does not complete a variable name", async () => {
        const { stdout, stderr, exitCode } =
          await $`FOOBAR=long && FOO=short && echo ${source} ${{ raw: "${FOO" }}${"BAR"}}`.env({ ...bunEnv });
        expect(stderr.toString()).toBe("");
        expect(stdout.toString()).toBe("short ${FOOBAR}\n");
        expect(exitCode).toBe(0);
      });

      test("does not name a variable from the environment", async () => {
        const { stdout, stderr, exitCode } = await $`echo ${source} ${open}${"SHELL_TEST_SECRET"}}`.env({
          ...bunEnv,
          FOO: "bar",
          SHELL_TEST_SECRET: "hunter2",
        });
        expect(stderr.toString()).toBe("");
        expect(stdout.toString()).toBe("bar ${SHELL_TEST_SECRET}\n");
        expect(exitCode).toBe(0);
      });

      test("when $ is called with a strings array", async () => {
        const { stdout, stderr, exitCode } = await $({ raw: ["FOO=bar && echo ${FOO} ${", "}"] } as any, name);
        expect(stderr.toString()).toBe("");
        expect(stdout.toString()).toBe("bar ${FOO}\n");
        expect(exitCode).toBe(0);
      });
    });

    // The template opens the form and its operator. The value is the word, and it is data there.
    describe("interpolated value in the word of a literal ${NAME<op>", () => {
      const open = { raw: "${SHELL_TEST_UNSET:-" };
      TestBuilder.command`echo ${open}${"a; echo INJECTED"}}`.stdout("a; echo INJECTED\n").runAsTest("a command");
      TestBuilder.command`echo ${open}${"$(echo INJECTED) `echo INJECTED` $HOME"}}`
        .stdout("$(echo INJECTED) `echo INJECTED` $HOME\n")
        .runAsTest("a substitution or a variable");
      TestBuilder.command`echo ${open}${"a}b"}}c ${open}${"x y"}}`.stdout("a}bc x y\n").runAsTest("a closing brace");
      TestBuilder.command`echo ${open}${"~"}} ${open}${"*"}} ${open}${"${FOO:-d}"}}`
        .stdout("~ * ${FOO:-d}\n")
        .runAsTest("a tilde, a glob or another form");
      TestBuilder.command`echo ${open}${"plain"}} ${{ raw: "${SHELL_TEST_UNSET:-a" }}${"b"}}`
        .stdout("plain ab\n")
        .runAsTest("plain text");
      TestBuilder.command`true ${{ raw: "${SHELL_TEST_A:=" }}${"$(echo INJECTED)"}}; echo "$SHELL_TEST_A"`
        .stdout("$(echo INJECTED)\n")
        .runAsTest("the value of an assignment");
      TestBuilder.command`echo ${{ raw: "${SHELL_TEST_UNSET:?" }}${"need $HOME; echo INJECTED"}}; echo not reached`
        .exitCode(1)
        .stderr("bun: SHELL_TEST_UNSET: need $HOME; echo INJECTED\n")
        .runAsTest("the message of a ?");
      TestBuilder.command`X=a.b.c; echo ${{ raw: "${X%" }}${".*"}} ${{ raw: "${X%%." }}${"*"}}`
        .stdout("a.b.c a.b.c\n")
        .runAsTest("a * in a pattern is no wildcard");

      test("blanks make no new argument", async () => {
        const { stdout } = await $`${BUN} -e ${printArgs} -- ${open}${"x y"}} ${open}${" lead"}} ${open}${"a"} ${"b"}}`;
        expect(JSON.parse(stdout.toString())).toEqual(["x y", " lead", "a", "b"]);
      });

      test("a Blob, a Response or a Buffer is an error", () => {
        for (const value of [new Blob(["x"]), new Response("x"), Buffer.from("x")]) {
          // `void`: the call itself is to throw. `toThrow` would wait for a promise that the function returns.
          expect(() => void $`echo ${open}${value}}`).toThrow("JS object reference not allowed in parameter expansion");
        }
      });
    });

    test("can't escape a js string/obj ref", async () => {
      const shellvar = "$FOO";
      await TestBuilder.command`FOO=bar && echo \\${shellvar}`.stdout(`\\$FOO\n`).run();
      const buf = new Uint8Array(1);

      expect(async () => {
        await TestBuilder.command`echo hi > \\${buf}`.error("Redirection with no file").run();
      });
    });

    test("in command position", async () => {
      const x = "echo hi";
      await TestBuilder.command`${x}`.exitCode(1).stderr("bun: command not found: echo hi\n").run();
    });

    test("arrays", async () => {
      const x = ["echo", "hi"];
      await TestBuilder.command`${x}`.stdout("hi\n").run();
    });
  });

  describe("quiet", async () => {
    test("basic", async () => {
      // Check its buffered
      {
        const { stdout, stderr } = await $`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e "console.log('hi'); console.error('lol')"`;
        expect(stdout.toString()).toEqual("hi\n");
        expect(stderr.toString()).toEqual("lol\n");
      }

      // Check it doesn't write to stdout
      const { stdout, stderr } = Bun.spawnSync(
        [
          BUN,
          "-e",
          "await Bun.$`BUN_DEBUG_QUIET_LOGS=1 ${process.argv0} -e \"console.log('hi'); console.error('lol')\"`.quiet()",
        ],
        {
          env: { BUN_DEBUG_QUIET_LOGS: "1" },
        },
      );
      expect(stdout.toString()).toBe("");
      expect(stderr.toString()).toBe("");
    });

    test("cmd subst", async () => {
      await TestBuilder.command`echo $(echo hi)`.quiet().stdout("hi\n").run();
    });

    test.each([
      { value: undefined, expectedQuiet: true, description: "quiet()" },
      { value: true, expectedQuiet: true, description: "quiet(true)" },
      { value: false, expectedQuiet: false, description: "quiet(false)" },
    ])("$description suppresses output: $expectedQuiet", async ({ value, expectedQuiet }) => {
      // Test with spawned process to check actual stdout
      const quietArg = value === undefined ? "" : value.toString();
      const { stdout, stderr } = Bun.spawnSync(
        [BUN, "-e", `await Bun.$\`echo "test output"\`.quiet(${quietArg === undefined ? "" : quietArg})`],
        {
          env: { BUN_DEBUG_QUIET_LOGS: "1" },
        },
      );

      if (expectedQuiet) {
        expect(stdout.toString()).toBe("");
      } else {
        expect(stdout.toString()).toBe("test output\n");
      }
      expect(stderr.toString()).toBe("");
    });
  });

  test("failing stmt edgecase", async () => {
    const { stdout } =
      await $`mkdir foo; touch ./foo/lol ./foo/nice ./foo/lmao; mkdir foo/bar; touch ./foo/bar/great; touch ./foo/bar/wow; ls foo -R`.cwd(
        temp_dir,
      );
  });

  // test("invalid js obj", async () => {
  //   const lol = {
  //     hi: "lmao",
  //   };
  //   await TestBuilder.command`echo foo > ${lol}`.error("Invalid JS object used in shell: [object Object]").run();
  //   const r = new RegExp("hi");
  //   await TestBuilder.command`echo foo > ${r}`.error("Invalid JS object used in shell: /hi/").run();
  // });

  test("empty_input", async () => {
    await TestBuilder.command``.run();
    await TestBuilder.command`     `.run();
    await TestBuilder.command`
`.run();
    await TestBuilder.command`
    `.run();
    await TestBuilder.command`
`.run();
  });

  describe("echo+cmdsubst edgecases", async () => {
    async function doTest(cmd: string, expected: string) {
      test(cmd, async () => {
        const { stdout } = await $`${{ raw: cmd }}`;
        expect(stdout.toString()).toEqual(expected);
      });
    }

    // funny/crazy edgecases thanks to @paperclover and @Electroid
    doTest(`echo "$(echo 1; echo 2)"`, "1\n2\n");
    doTest(`echo "$(echo "1" ; echo "2")"`, "1\n2\n");
    doTest(`echo $(echo 1; echo 2)`, "1 2\n");

    // Issue: #8982
    // https://github.com/oven-sh/bun/issues/8982
    describe("word splitting", async () => {
      TestBuilder.command`echo $(echo id)/$(echo region)`.stdout("id/region\n").runAsTest("concatenated cmd substs");
      TestBuilder.command`echo $(echo hi id)/$(echo region)`
        .stdout("hi id/region\n")
        .runAsTest("cmd subst with whitespace gets split");

      // Make sure its one whole argument
      TestBuilder.command`echo {"console.log(JSON.stringify(process.argv.slice(2)))"} > temp_script.ts; BUN_DEBUG_QUIET_LOGS=1 ${BUN} run temp_script.ts $(echo id)/$(echo region)`
        .stdout('["id/region"]\n')
        .ensureTempDir()
        .runAsTest("make sure its one whole argument");

      // Make sure its two separate arguments
      TestBuilder.command`echo {"console.log(JSON.stringify(process.argv.slice(2)))"} > temp_script.ts; BUN_DEBUG_QUIET_LOGS=1 ${BUN} run temp_script.ts $(echo hi id)/$(echo region)`
        .stdout('["hi","id/region"]\n')
        .ensureTempDir()
        .runAsTest("make sure its two separate arguments");
    });
  });

  describe("unicode", () => {
    test("basic", async () => {
      const whatsupbro = "元気かい、兄弟";
      const { stdout } = await $`echo ${whatsupbro}`;

      expect(stdout.toString("utf8")).toEqual(whatsupbro + "\n");
    });

    test("escape unicode", async () => {
      const { stdout } = await $`echo \\弟\\気`;
      expect(stdout.toString("utf8")).toEqual("\\弟\\気\n");
    });

    /**
     * Only A-Z, a-z, 0-9, and _ are allowed in variable names
     *
     * Using unicode in var name will interpret the assignment as a command.
     */
    //
    test("varname fails", async () => {
      const whatsupbro = "元気かい、兄弟";
      await TestBuilder.command`${whatsupbro}=NICE; echo $${whatsupbro}`
        .stdout("$元気かい、兄弟\n")
        .stderr("bun: command not found: 元気かい、兄弟=NICE\n")
        .run();
    });

    test("var value", async () => {
      const error = await runWithErrorPromise(async () => {
        const whatsupbro = "元気かい、兄弟";
        const { stdout } = await $`FOO=${whatsupbro}; echo $FOO`;
        expect(stdout.toString("utf-8")).toEqual(whatsupbro + "\n");
      });
      expect(error).toBeUndefined();
    });

    test("in compound word", async () => {
      const whatsupbro = "元気かい、兄弟";
      const holymoly = "ホーリーモーリー";
      const { stdout } = await $`echo "${whatsupbro}&&nice"${holymoly}`;

      expect(stdout.toString("utf-8")).toEqual(`${whatsupbro}&&nice${holymoly}\n`);
    });

    test("cmd subst", async () => {
      const haha = "ハハ";
      const { stdout } = await $`echo $(echo ${haha})`;

      expect(stdout.toString("utf-8")).toEqual(`${haha}\n`);
    });

    // #9823
    TestBuilder.command`AUTH_COOKIE_SECUREALKJAKJDLASJDKLSAJD=false; echo $AUTH_COOKIE_SECUREALKJAKJDLASJDKLSAJD`
      .stdout("false\n")
      .runAsTest("long varname");

    // test("invalid lone surrogate fails", async () => {
    //   const err = await runWithErrorPromise(async () => {
    //     const loneSurrogate = randomLoneSurrogate();
    //     const buffer = new Uint8Array(8192);
    //     const result = await $`echo ${loneSurrogate} > ${buffer}`;
    //   });
    //   console.log("ERR", err)
    //   expect(err?.message).toEqual("Shell script string contains invalid UTF-16");
    // });

    // test("invalid surrogate pair fails", async () => {
    //   const err = await runWithErrorPromise(async () => {
    //     const loneSurrogate = randomInvalidSurrogatePair();
    //     const buffer = new Uint8Array(8192);
    //     const result = $`echo ${loneSurrogate} > ${buffer}`;
    //   });
    //   expect(err?.message).toEqual("Shell script string contains invalid UTF-16");
    // });
  });

  describe("latin-1", async () => {
    describe("basic", async () => {
      TestBuilder.command`echo ${"à"}`.stdout("à\n").runAsTest("lone latin-1 character");
      TestBuilder.command`echo ${" à"}`.stdout(" à\n").runAsTest("latin-1 character preceded by space");
      TestBuilder.command`echo ${"à¿"}`.stdout("à¿\n").runAsTest("multiple latin-1 characters");
      TestBuilder.command`echo ${'"à¿"'}`.stdout('"à¿"\n').runAsTest("latin-1 characters in quotes");
      // An ASCII run before the first non-ASCII code unit must not be emitted
      // twice. This shape (ASCII prefix + Latin-1 + no shell metacharacters)
      // takes the no-escape append_latin1_impl path, unlike every case above.
      TestBuilder.command`echo ${"café"}`.stdout("café\n").runAsTest("ascii prefix before a latin-1 character");
      TestBuilder.command`echo ${"résumé"}`.stdout("résumé\n").runAsTest("interleaved ascii and latin-1 runs");
      TestBuilder.command`echo ${{ raw: "café" }}`
        .stdout("café\n")
        .runAsTest("ascii prefix before a latin-1 character via raw");
    });
  });

  test("redirect Uint8Array", async () => {
    const buffer = new Uint8Array(1 << 20);
    const result = await $`cat ${import.meta.path} > ${buffer}`;

    const sentinel = sentinelByte(buffer);
    const thisFile = Bun.file(import.meta.path);

    expect(new TextDecoder().decode(buffer.slice(0, sentinel))).toEqual(await thisFile.text());
  });

  test("redirect Buffer", async () => {
    const buffer = Buffer.alloc(1 << 20);
    const result = await $`cat ${import.meta.path} > ${buffer}`;

    const thisFile = Bun.file(import.meta.path);

    expect(new TextDecoder().decode(buffer.slice(0, sentinelByte(buffer)))).toEqual(await thisFile.text());
  });

  test("redirect Bun.File", async () => {
    const filepath = join(temp_dir, "lmao.txt");
    const file = Bun.file(filepath);
    const thisFileText = await Bun.file(import.meta.path).text();
    const result = await $`cat ${import.meta.path} > ${file}`;

    expect(await file.text()).toEqual(thisFileText);
  });

  test("redirect stdin from a ReadableStream throws", async () => {
    for (const cmd of ["cat", "echo", "true && cat", `${BUN} -e "process.stdin.pipe(process.stdout)"`]) {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello from a stream\n"));
          controller.close();
        },
      });
      expect(async () => await $`${{ raw: cmd }} < ${stream}`.env(bunEnv).quiet()).toThrow(
        "ReadableStream is not supported as a shell redirect yet",
      );
    }
    const stream = new Response("hello from a stream\n").body!;
    expect(await $`cat < ${await new Response(stream).blob()}`.text()).toBe("hello from a stream\n");
  });

  describe.each([
    ["cat", "cat"],
    ["an external command", `${BUN} -e "process.stdin.pipe(process.stdout)"`],
  ])("redirect stdin of %s from a Response", (_, command) => {
    const cat = { raw: command };
    const thrown = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        e => e,
      );

    test("whose body has not arrived", async () => {
      const gate = Promise.withResolvers<void>();
      await using server = Bun.serve({
        port: 0,
        fetch: () =>
          new Response(async function* () {
            yield "first ";
            await gate.promise;
            yield "second";
          }),
      });
      const response = await fetch(server.url);
      const output = $`${cat} < ${response} | cat`.env(bunEnv).text();
      gate.resolve();
      expect(await output).toBe("first second");
      expect(response.bodyUsed).toBe(true);
    });

    test("larger than a pipe's buffer", async () => {
      const body = Buffer.alloc(3 * 1024 * 1024, "0123456789abcdef");
      await using server = Bun.serve({ port: 0, fetch: () => new Response(body) });
      const { stdout } = await $`${cat} < ${await fetch(server.url)}`.env(bunEnv).quiet();
      expect(stdout.equals(body)).toBe(true);
    });

    test("over a stream, only if the command runs", async () => {
      const response = new Response(
        new ReadableStream({
          async pull(controller) {
            controller.enqueue("from a ");
            await Bun.sleep(1);
            controller.enqueue("stream\n");
            controller.close();
          },
        }),
      );
      expect(await $`echo start; false && ${cat} < ${response}; echo end`.env(bunEnv).nothrow().text()).toBe(
        "start\nend\n",
      );
      expect(response.bodyUsed).toBe(false);
      expect(await $`${cat} < ${response}`.env(bunEnv).text()).toBe("from a stream\n");
    });

    test("over a file", async () => {
      using dir = tempDir("shell-response-file", { "body.txt": "from a file\n" });
      const path = join(String(dir), "body.txt");
      expect(await $`${cat} < ${new Response(Bun.file(path))}`.env(bunEnv).text()).toBe("from a file\n");
    });

    test("whose body failed before", async () => {
      await using server = Bun.serve({
        port: 0,
        fetch: () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
      });
      const controller = new AbortController();
      const response = await fetch(server.url, { signal: controller.signal });
      controller.abort(new RangeError("the body failed"));
      expect(await thrown($`${cat} < ${response}`.env(bunEnv).quiet())).toBe(controller.signal.reason);
    });

    test("whose body fails halfway", async () => {
      const reason = new RangeError("the body failed");
      const response = new Response(
        new ReadableStream({
          async pull(controller) {
            controller.enqueue("partial");
            await Bun.sleep(1);
            controller.error(reason);
          },
        }),
      );
      expect(await thrown($`${cat} < ${response}`.env(bunEnv).quiet())).toBe(reason);
    });

    test("whose body was used", async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue("once");
          controller.close();
        },
      });
      for (const response of [new Response("once"), new Response(stream)]) {
        expect(await $`${cat} < ${response}`.env(bunEnv).text()).toBe("once");
        const error = await thrown($`${cat} < ${response}`.env(bunEnv).quiet());
        expect(error).toMatchObject({ code: "ERR_BODY_ALREADY_USED" });
      }
    });

    test("that another command of the pipeline fails without", async () => {
      const cancelled = Promise.withResolvers<void>();
      const endless = new Response(
        new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => cancelled.resolve() }),
      );
      const used = new Response("used");
      await used.text();
      const error = await thrown($`${cat} < ${endless} | ${cat} < ${used}`.env(bunEnv).quiet());
      expect(error).toMatchObject({ code: "ERR_BODY_ALREADY_USED" });
      await cancelled.promise;
    });
  });

  // Elsewhere the rows above run the system's `cat`.
  test("redirect stdin of the builtin cat from a Response", async () => {
    using dir = tempDir("shell-builtin-cat-response", { "body.txt": "from a file\n" });
    const script = /* js */ `
      import { $ } from "bun";
      const stream = fail =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              controller.enqueue("from a ");
              await Bun.sleep(1);
              if (fail) return controller.error(new RangeError("the body failed"));
              controller.enqueue("stream");
              controller.close();
            },
          }),
        );
      const large = new Response(async function* () {
        for (let i = 0; i < 32; i++) yield Buffer.alloc(64 * 1024, "x");
      });
      const { promise: cancelled, resolve: cancel } = Promise.withResolvers();
      const endless = new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel }));
      const used = new Response("used");
      await used.text();
      const error = promise => promise.then(() => "no error", e => e.message);
      const results = [
        await $\`cat < \${stream(false)}\`.text(),
        await $\`cat < \${new Response(Bun.file("body.txt"))}\`.text(),
        (await $\`cat < \${large}\`.quiet()).stdout.length,
        await error($\`cat < \${stream(true)}\`.quiet()),
        await error($\`cat < \${endless} | cat < \${used}\`.quiet()),
      ];
      const missing = Bun.file("missing.txt");
      for (const body of [() => missing, () => missing.slice(1, 3), () => missing.stream()]) {
        const { stdout, stderr, exitCode } = await $\`cat < \${new Response(body())}; echo next\`.nothrow().quiet();
        results.push([stdout.toString(), stderr.toString(), exitCode]);
        results.push((await $\`cat < \${new Response(body())}\`.nothrow().quiet()).exitCode);
      }
      await cancelled;
      console.log(JSON.stringify(results));
    `;
    await using proc = Bun.spawn({
      cmd: [bunExe(), "-e", script],
      env: { ...bunEnv, BUN_ENABLE_EXPERIMENTAL_SHELL_BUILTINS: "1" },
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual([
      "from a stream",
      "from a file\n",
      32 * 64 * 1024,
      "the body failed",
      "Body already used",
      ["next\n", "bun: No such file or directory: missing.txt", 0],
      1,
      ["next\n", "bun: No such file or directory: missing.txt", 0],
      1,
      ["next\n", "bun: No such file or directory: missing.txt", 0],
      1,
    ]);
    expect(exitCode).toBe(0);
  });

  test.each([
    ["does not read stdin", "echo true"],
    ["stops reading early", `${BUN} -e "process.stdin.once('data', d => (console.log(d.length > 0), process.exit()))"`],
  ])("a Response redirected to a command that %s is cancelled", async (_, command) => {
    const cancelled = Promise.withResolvers<void>();
    const response = new Response(
      new ReadableStream({
        async pull(controller) {
          await Bun.sleep(1);
          controller.enqueue(Buffer.alloc(64 * 1024, "x"));
        },
        cancel: () => cancelled.resolve(),
      }),
    );
    expect(await $`${{ raw: command }} < ${response}`.env(bunEnv).text()).toBe("true\n");
    await cancelled.promise;
  });

  // TODO This sometimes fails
  test("redirect stderr", async () => {
    const buffer = Buffer.alloc(128, 0);
    const code = /* ts */ `
    for (let i = 0; i < 10; i++) {
      console.error('LMAO')
    }
    `;

    await $`${BUN} -e ${code} 2> ${buffer}`.env(bunEnv);

    console.log(buffer);
    expect(new TextDecoder().decode(buffer.slice(0, sentinelByte(buffer)))).toEqual(
      `LMAO\nLMAO\nLMAO\nLMAO\nLMAO\nLMAO\nLMAO\nLMAO\nLMAO\nLMAO\n`,
    );
  });

  test("pipeline", async () => {
    const { stdout } = await $`echo "LMAO" | cat`;

    expect(stdout.toString()).toEqual("LMAO\n");
  });

  // The builtin cat is only on by default on Windows; the flag turns it on
  // everywhere. Captured output finishes the command from the reader side,
  // output on a real fd also goes through the writer completions, and the
  // missing-file case with stderr on a fd finishes from the writer side alone.
  test("builtin cat finishes from its reader and writer completions", async () => {
    using dir = tempDir("builtin-cat", {});
    const script = /* ts */ `
      import { $ } from "bun";
      $.nothrow();
      const results = {};
      for (const [name, run] of Object.entries({
        "captured": () => $\`echo hi | cat\`,
        "stdout to fd": () => $\`echo hi | cat > out.txt\`,
        "missing file, stderr captured": () => $\`cat missing.txt\`,
        "missing file, stderr to fd": () => $\`cat missing.txt 2> err.txt\`,
      })) {
        const r = await run().quiet();
        results[name] = { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode };
      }
      results["out.txt"] = await Bun.file("out.txt").text();
      results["err.txt"] = await Bun.file("err.txt").text();
      console.log(JSON.stringify(results));
    `;
    await using proc = Bun.spawn({
      cmd: [bunExe(), "-e", script],
      env: { ...bunEnv, BUN_ENABLE_EXPERIMENTAL_SHELL_BUILTINS: "1" },
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(stderr).toBe("");
    // On Windows the message carries the absolute path (shell_openat only
    // re-tags the error with the argument as written on POSIX).
    const missingFileError = expect.stringMatching(/^cat: (.*[\\/])?missing\.txt: No such file or directory\n$/);
    expect(JSON.parse(stdout)).toEqual({
      "captured": { stdout: "hi\n", stderr: "", exitCode: 0 },
      "stdout to fd": { stdout: "", stderr: "", exitCode: 0 },
      "missing file, stderr captured": { stdout: "", stderr: missingFileError, exitCode: 1 },
      "missing file, stderr to fd": { stdout: "", stderr: "", exitCode: 1 },
      "out.txt": "hi\n",
      "err.txt": missingFileError,
    });
    expect(exitCode).toBe(0);
  });

  // `ulimit -n` caps the fd table of the child so the pipeline cannot create
  // its pipes (EMFILE). The pipeline must print the error on its stderr and
  // finish with exit code 1 so the `$` promise settles and the script goes on,
  // instead of throwing from inside the interpreter and never completing.
  describe.skipIf(isWindows)("pipeline that fails to create its pipes", () => {
    const runWithFdLimit = (limit: number, script: string, env = bunEnv) =>
      Bun.spawn({
        cmd: ["/bin/sh", "-c", `ulimit -n ${limit} && exec "$1" -e "$2"`, "sh", bunExe(), script],
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

    test("reports EMFILE on stderr and finishes with exit code 1", async () => {
      // 24 pipes need 48 fds; the whole process gets 32.
      const pipeline = ["echo hi", ...Array(24).fill("cat")].join(" | ");
      const script = /* ts */ `
        import { $ } from "bun";
        const results = {};
        const record = (name, r) => {
          results[name] = { stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode };
        };
        record("stderr captured", await $\`${pipeline}\`.nothrow().quiet());
        record("stderr on a fd", await $\`${pipeline}\`.nothrow());
        record("script continues", await $\`${pipeline}; echo after\`.nothrow().quiet());
        try {
          await $\`${pipeline}\`.quiet();
          results["throws"] = "did not throw";
        } catch (e) {
          record("throws", e);
        }
        console.log(JSON.stringify(results));
      `;
      await using proc = runWithFdLimit(32, script);
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("bun: Too many open files\n");
      expect(JSON.parse(stdout)).toEqual({
        "stderr captured": { stdout: "", stderr: "bun: Too many open files\n", exitCode: 1 },
        "stderr on a fd": { stdout: "", stderr: "bun: Too many open files\n", exitCode: 1 },
        "script continues": { stdout: "after\n", stderr: "bun: Too many open files\n", exitCode: 0 },
        "throws": { stdout: "", stderr: "bun: Too many open files\n", exitCode: 1 },
      });
      expect(exitCode).toBe(0);
    });

    // Pipelines of growing length against a fixed fd budget. The short ones
    // fit. Past some length the pipes still fit but the per-command `dup` of
    // the cwd fd fails. Past that the pipes themselves fail. Every pipeline
    // must finish, either with its output or with the EMFILE message.
    test("reports EMFILE from the per-command env dup and finishes", async () => {
      const script = /* ts */ `
        import { $ } from "bun";
        const results = [];
        for (let n = 2; n <= 16; n++) {
          const pipeline = ["echo hi", ...Array(n - 1).fill("cat")].join(" | ");
          const r = await $\`\${{ raw: pipeline }}\`.nothrow().quiet();
          results.push({ stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode });
        }
        console.log(JSON.stringify(results));
      `;
      // The builtin cat keeps this to pipes and dups: no subprocess, so no
      // spawn-time fds change the accounting.
      await using proc = runWithFdLimit(32, script, { ...bunEnv, BUN_ENABLE_EXPERIMENTAL_SHELL_BUILTINS: "1" });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      const results = JSON.parse(stdout);
      const ok = { stdout: "hi\n", stderr: "", exitCode: 0 };
      const emfile = { stdout: "", stderr: "bun: Too many open files\n", exitCode: 1 };
      const firstFailure = results.findIndex(r => r.exitCode !== 0);
      expect(firstFailure).toBeGreaterThan(0);
      expect(results).toEqual([...Array(firstFailure).fill(ok), ...Array(results.length - firstFailure).fill(emfile)]);
      expect(exitCode).toBe(0);
    });

    // Same sweep with a subshell at the head. A subshell runs a Script of its
    // own, so if the pipeline started it before a later command's `dup`
    // failed, tearing the pipeline down would leave that Script behind with
    // the subshell's echo still writing into the pipe. The echo then reports
    // to a freed node once the pipe is closed under it. No child may start
    // until every child is set up.
    test("reports EMFILE from the per-command env dup when the head is a subshell", async () => {
      const script = /* ts */ `
        import { $ } from "bun";
        const results = [];
        for (let n = 2; n <= 16; n++) {
          const pipeline = ["(echo hi)", ...Array(n - 1).fill("cat")].join(" | ");
          const r = await $\`\${{ raw: pipeline }}\`.nothrow().quiet();
          results.push({ stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode });
          // One event loop turn, so that a write a torn-down child left in
          // flight completes (and reports) before the next pipeline runs.
          await Bun.sleep(0);
        }
        console.log(JSON.stringify(results));
      `;
      await using proc = runWithFdLimit(32, script, { ...bunEnv, BUN_ENABLE_EXPERIMENTAL_SHELL_BUILTINS: "1" });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      const results = JSON.parse(stdout);
      const ok = { stdout: "hi\n", stderr: "", exitCode: 0 };
      const emfile = { stdout: "", stderr: "bun: Too many open files\n", exitCode: 1 };
      const firstFailure = results.findIndex(r => r.exitCode !== 0);
      expect(firstFailure).toBeGreaterThan(0);
      expect(results).toEqual([...Array(firstFailure).fill(ok), ...Array(results.length - firstFailure).fill(emfile)]);
      expect(exitCode).toBe(0);
    });
  });

  describe("operators no spaces", async () => {
    TestBuilder.command`echo LMAO|cat`.stdout("LMAO\n").runAsTest("pipeline");
    TestBuilder.command`echo foo&&echo hi`.stdout("foo\nhi\n").runAsTest("&&");
    TestBuilder.command`echo foo||echo hi`.stdout("foo\n").runAsTest("||");
    TestBuilder.command`echo foo>hi.txt`.ensureTempDir().fileEquals("hi.txt", "foo\n").runAsTest("||");
    TestBuilder.command`echo hifriends#lol`.stdout("hifriends#lol\n").runAsTest("#");
  });

  test("cmd subst", async () => {
    const haha = "noice";
    const { stdout } = await $`echo $(echo noice)`;
    expect(stdout.toString()).toEqual(`noice\n`);
  });

  describe("empty_expansion", () => {
    TestBuilder.command`$(exit 0) && echo hi`.stdout("hi\n").runAsTest("empty command subst");
    TestBuilder.command`$(exit 1) && echo hi`.exitCode(1).runAsTest("empty command subst 2");
    TestBuilder.command`FOO="" $FOO`.runAsTest("empty var");
  });

  describe("a quoted expansion is one argument, also when it is empty", () => {
    const printArgv = `console.log(JSON.stringify(process.argv.slice(2)))`;
    const argv = (expected: string[]) => (out: string) => expect(JSON.parse(out)).toEqual(expected);

    TestBuilder.command`A=; B=; ${BUN} run ./argv.ts x "$A" y "$UNSET_VARIABLE" z "$A$B" w`
      .ensureTempDir()
      .file("argv.ts", printArgv)
      .stdout(argv(["x", "", "y", "", "z", "", "w"]))
      .runAsTest("a variable that is empty or not set");

    TestBuilder.command`A=; ${BUN} run ./argv.ts x "$(true)" y "$(echo)" z "$A$(true)" w`
      .ensureTempDir()
      .file("argv.ts", printArgv)
      .stdout(argv(["x", "", "y", "", "z", "", "w"]))
      .runAsTest("a command substitution that prints nothing");

    TestBuilder.command`A=; ${BUN} run ./argv.ts x $A y $UNSET_VARIABLE z $(true) w`
      .ensureTempDir()
      .file("argv.ts", printArgv)
      .stdout(argv(["x", "y", "z", "w"]))
      .runAsTest("without the quotes it is still no argument");

    TestBuilder.command`A=; B=b; ${BUN} run ./argv.ts "$A"x x"$A" "$A$B" "$A $A" "$B" "$(echo b)" "$A"'' "$A""$A"`
      .ensureTempDir()
      .file("argv.ts", printArgv)
      .stdout(argv(["x", "x", "b", " ", "b", "b", "", ""]))
      .runAsTest("next to text, to other variables and to other quotes");

    // echo joins its arguments with one space, so an empty argument shows as two spaces.
    TestBuilder.command`${BUN} run ./positional.bun.sh; ${BUN} run ./positional.bun.sh a`
      .ensureTempDir()
      .file("positional.bun.sh", `echo x "$1" y $1 z "$2" w\n`)
      .stdout("x  y z  w\nx a y a z  w\n")
      .runAsTest("a positional parameter that is not set");

    TestBuilder.command`A=; B="$A"; C="$A$(true)"; echo "[$B]" "[$C]"`.stdout("[] []\n").runAsTest("in an assignment");

    TestBuilder.command`cd "$UNSET_VARIABLE" && pwd`
      .ensureTempDir()
      .stdout("$TEMP_DIR\n")
      .runAsTest("cd gets the empty operand and does not go to the home directory");

    TestBuilder.command`echo x ~"$UNSET_VARIABLE" y ~"$(true)" z ~$UNSET_VARIABLE w`
      .stdout("x  y  z w\n")
      .runAsTest("after a tilde it is an empty argument and not the home directory");

    TestBuilder.command`export A=1 "$UNSET_VARIABLE" B=2 && echo not reached; echo "$A$B"; export =3 || echo failed`
      .stdout("12\nfailed\n")
      .stderr('export: not a valid variable name: ""\nexport: not a valid variable name: "=3"\n')
      .runAsTest("export fails on the empty name and still exports the others");

    // `[` is a program on POSIX. Windows has none.
    describe.skipIf(isWindows)("as the operand of test(1)", () => {
      TestBuilder.command`A=; [ -n "$A" ] && echo "not empty" || echo empty`
        .stdout("empty\n")
        .runAsTest("-n is false for an empty variable");

      TestBuilder.command`A=; [ "$A" = x ] && echo equal || echo different`
        .stdout("different\n")
        .runAsTest("a comparison keeps its left side");

      TestBuilder.command`[ -f "$UNSET_VARIABLE" ] && echo "a file" || echo "no file"`
        .stdout("no file\n")
        .runAsTest("-f is false for a variable that is not set");
    });
  });

  describe("an empty word is not a command", () => {
    const NOT_FOUND = "bun: command not found: \n";
    const run = async (script: string) => {
      const { stdout, stderr, exitCode } = await $`${{ raw: script }}`.nothrow().quiet();
      return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
    };

    test.each([`""`, `''`, `"$UNSET_VARIABLE"`, `"$(true)"`, `"" echo hi`, `"$UNSET_VARIABLE" echo hi`])(
      "%s fails",
      async script => {
        expect(await run(script)).toEqual({ stdout: "", stderr: NOT_FOUND, exitCode: 1 });
      },
    );

    test("an interpolated empty string fails", async () => {
      const { stdout, stderr, exitCode } = await $`${""} echo hi`.nothrow().quiet();
      expect({ stdout: stdout.toString(), stderr: stderr.toString(), exitCode }).toEqual({
        stdout: "",
        stderr: NOT_FOUND,
        exitCode: 1,
      });
    });

    test("the next command still runs", async () => {
      expect(await run(`"$UNSET_VARIABLE" || echo fallback`)).toEqual({
        stdout: "fallback\n",
        stderr: NOT_FOUND,
        exitCode: 0,
      });
    });

    test("an expansion without quotes is no word, and the command is the next word", async () => {
      expect(await run(`$UNSET_VARIABLE echo hi`)).toEqual({ stdout: "hi\n", stderr: "", exitCode: 0 });
      expect(await run(`$UNSET_VARIABLE`)).toEqual({ stdout: "", stderr: "", exitCode: 0 });
      expect(await run(`$(true)`)).toEqual({ stdout: "", stderr: "", exitCode: 0 });
      expect(await run(`$(false)`)).toEqual({ stdout: "", stderr: "", exitCode: 1 });
    });
  });

  describe("tilde_expansion", () => {
    describe("with paths", async () => {
      TestBuilder.command`echo ~/Documents`.stdout(`${process.env.HOME}/Documents\n`).runAsTest("normal");
      TestBuilder.command`echo ~/Do"cu"me"nts"`.stdout(`${process.env.HOME}/Documents\n`).runAsTest("compound word");
      TestBuilder.command`echo ~/LOL hi hello`.stdout(`${process.env.HOME}/LOL hi hello\n`).runAsTest("multiple words");
      TestBuilder.command`HOME=/h USERPROFILE=/h && echo ~'\x'`
        .stdout(isWindows ? "/h\\x\n" : "~\\x\n")
        .runAsTest("backslash");
    });

    describe("normal", async () => {
      TestBuilder.command`echo ~`.stdout(`${process.env.HOME}\n`).runAsTest("lone tilde");
      TestBuilder.command`echo ~~`.stdout(`~~\n`).runAsTest("double tilde");
      TestBuilder.command`echo ~ hi hello`.stdout(`${process.env.HOME} hi hello\n`).runAsTest("multiple words");
    });

    TestBuilder.command`HOME="" USERPROFILE="" && echo ~ && echo ~/Documents`
      .stdout("\n/Documents\n")
      .runAsTest("empty $HOME or $USERPROFILE");

    describe("modified $HOME or $USERPROFILE", async () => {
      TestBuilder.command`HOME=lmao USERPROFILE=lmao && echo ~`.stdout("lmao\n").runAsTest("1");

      TestBuilder.command`HOME=lmao USERPROFILE=lmao && echo ~ && echo ~/Documents`
        .stdout("lmao\nlmao/Documents\n")
        .runAsTest("2");
    });

    describe("with command substitution", async () => {
      TestBuilder.command`HOME=/home/user USERPROFILE=/home/user && echo ~/$(echo bin)/subdir`
        .stdout("/home/user/bin/subdir\n")
        .runAsTest("atom after cmd subst is preserved");
      TestBuilder.command`HOME=/home/user USERPROFILE=/home/user && echo ~/$(echo a)/$(echo b)/c`
        .stdout("/home/user/a/b/c\n")
        .runAsTest("multiple cmd substs");
      TestBuilder.command`HOME=/home/user USERPROFILE=/home/user && echo ~$(echo /bin)/sub`
        .stdout("/home/user/bin/sub\n")
        .runAsTest("cmd subst immediately after tilde");
      TestBuilder.command`HOME=/home/user USERPROFILE=/home/user && echo ~/$(echo bin)`
        .stdout("/home/user/bin\n")
        .runAsTest("cmd subst as last atom");
      // The `~` is for the first argument that the word gives.
      TestBuilder.command`HOME=/home/user USERPROFILE=/home/user && for i in ~/$(echo 'x y') ~$(echo /x y); do echo "[$i]"; done`
        .stdout("[/home/user/x]\n[y]\n[/home/user/x]\n[y]\n")
        .runAsTest("cmd subst that gives two arguments");
    });

    describe("interpolated values", async () => {
      // A `~` that comes from an interpolated value is data, not syntax.
      TestBuilder.command`echo ${"~"}/x`.stdout("~/x\n").runAsTest("interpolated tilde stays literal");
      TestBuilder.command`echo ${"~/secret"}`.stdout("~/secret\n").runAsTest("interpolated tilde path stays literal");
      // A literal `~` in the source after an interpolation keeps its meaning.
      TestBuilder.command`echo ${"a b"}~/x`.stdout("a b~/x\n").runAsTest("literal tilde after interpolated value");
      TestBuilder.command`echo ${"a b"}~bak`
        .stdout("a b~bak\n")
        .runAsTest("backup-suffix idiom after interpolated value");
    });
  });

  // Ported from GNU bash "quote.tests"
  // https://github.com/bminor/bash/blob/f3b6bd19457e260b65d11f2712ec3da56cef463f/tests/quote.tests#L1
  // Some backtick tests are skipped, because of insane behavior:
  // For some reason, even though $(...) and `...` are suppoed to be equivalent,
  // doing:
  // echo "`echo 'foo\
  // bar'`"
  //
  // gives:
  // foobar
  //
  // While doing the same, but with $(...):
  // echo "$(echo 'foo\
  // bar')"
  //
  // gives:
  // foo\
  // bar
  //
  // I'm not sure why, this isn't documented behavior, so I'm choosing to ignore it.
  describe("gnu_quote", () => {
    // An unfortunate consequence of our use of String.raw and tagged template
    // functions for the shell make it so that we have to use { raw: string } to do
    // backtick command substitution
    const BACKTICK = { raw: "`" };

    // Single Quote
    TestBuilder.command`
echo 'foo
bar'
echo 'foo
bar'
echo 'foo\
bar'
`
      .stdout("foo\nbar\nfoo\nbar\nfoo\\\nbar\n")
      .runAsTest("Single Quote");

    TestBuilder.command`
echo "foo
bar"
echo "foo
bar"
echo "foo\
bar"
`
      .stdout("foo\nbar\nfoo\nbar\nfoobar\n")
      .runAsTest("Double Quote");

    TestBuilder.command`
echo ${BACKTICK}echo 'foo
bar'${BACKTICK}
echo ${BACKTICK}echo 'foo
bar'${BACKTICK}
echo ${BACKTICK}echo 'foo\
bar'${BACKTICK}
`
      .stdout(
        `foo bar
foo bar
foobar\n`,
      )
      .todo("insane backtick behavior")
      .runAsTest("Backslash Single Quote");

    TestBuilder.command`
echo "${BACKTICK}echo 'foo
bar'${BACKTICK}"
echo "${BACKTICK}echo 'foo
bar'${BACKTICK}"
echo "${BACKTICK}echo 'foo\
bar'${BACKTICK}"
`
      .stdout(
        `foo
bar
foo
bar
foobar\n`,
      )
      .todo("insane backtick behavior")
      .runAsTest("Double Quote Backslash Single Quote");

    TestBuilder.command`
echo $(echo 'foo
bar')
echo $(echo 'foo
bar')
echo $(echo 'foo\
bar')
`
      .stdout(
        `foo bar
foo bar
foo\\ bar\n`,
      )
      .runAsTest("Dollar Paren Single Quote");

    TestBuilder.command`
echo "$(echo 'foo
bar')"
echo "$(echo 'foo
bar')"
echo "$(echo 'foo\
bar')"
`
      .stdout(
        `foo
bar
foo
bar
foo\\
bar\n`,
      )
      .runAsTest("Dollar Paren Double Quote");

    TestBuilder.command`
echo "$(echo 'foo
bar')"
echo "$(echo 'foo
bar')"
echo "$(echo 'foo\
bar')"
`
      .stdout(
        `foo
bar
foo
bar
foo\\
bar\n`,
      )
      .runAsTest("Double Quote Dollar Paren Single Quote");
  });

  describe("escaped_newline", () => {
    const printArgs = /* ts */ `console.log(JSON.stringify(process.argv))`;

    TestBuilder.command /* sh */ `${BUN} run ./code.ts hi hello \
    on a newline!
  `
      .ensureTempDir()
      .file("code.ts", printArgs)
      .stdout(out => expect(JSON.parse(out).slice(2)).toEqual(["hi", "hello", "on", "a", "newline!"]))
      .runAsTest("single");

    TestBuilder.command /* sh */ `${BUN} run ./code.ts hi hello \
    on a newline! \
    and \
    a few \
    others!
  `
      .ensureTempDir()
      .file("code.ts", printArgs)
      .stdout(out =>
        expect(JSON.parse(out).slice(2)).toEqual(["hi", "hello", "on", "a", "newline!", "and", "a", "few", "others!"]),
      )
      .runAsTest("many");

    TestBuilder.command /* sh */ `${BUN} run ./code.ts hi hello \
    on a newline! \
    ooga"
booga"
  `
      .ensureTempDir()
      .file("code.ts", printArgs)
      .stdout(out => expect(JSON.parse(out).slice(2)).toEqual(["hi", "hello", "on", "a", "newline!", "ooga\nbooga"]))
      .runAsTest("quotes");
  });

  describe("glob expansion", () => {
    // Issue #8403: https://github.com/oven-sh/bun/issues/8403
    TestBuilder.command`ls *.sdfljsfsdf`
      .exitCode(1)
      .stderr("bun: no matches found: *.sdfljsfsdf\n")
      .runAsTest("No matches should fail");

    TestBuilder.command`FOO=*.lolwut; echo $FOO`
      .stdout("*.lolwut\n")
      .runAsTest("No matches in assignment position should print out pattern");

    TestBuilder.command`FOO=hi*; echo $FOO`
      .ensureTempDir()
      .stdout("hi*\n")
      .runAsTest("Trailing asterisk with no matches");

    TestBuilder.command`touch hihello; touch hifriends; FOO=hi*; echo $FOO`
      .ensureTempDir()
      .stdout(s => expect(s).toBeOneOf(["hihello hifriends\n", "hifriends hihello\n"]))
      .runAsTest("Trailing asterisk with matches, inline");

    TestBuilder.command`ls *.js`
      // Calling `ensureTempDir()` changes the cwd here
      .ensureTempDir()
      .file("foo.js", "foo")
      .file("bar.js", "bar")
      .stdout(out => {
        expect(sortedShellOutput(out)).toEqual(sortedShellOutput("foo.js\nbar.js\n"));
      })
      .runAsTest("Should work with a different cwd");

    describe("interpolated values cannot inject glob syntax", () => {
      // Only `*`/`**` written literally in the template act as glob syntax.
      // Metacharacters arriving via `${...}` interpolation are data and must
      // match only files containing them literally.
      TestBuilder.command`echo ${"**/"}*`
        .ensureTempDir()
        .file("f.txt", "f")
        .directory("sub")
        .file("sub/deep.txt", "deep")
        .exitCode(1)
        .stderr("bun: no matches found: **/*\n")
        .runAsTest("injected ** does not recurse");

      TestBuilder.command`echo a${"?"}*`
        .ensureTempDir()
        .file("ax.txt", "ax")
        .exitCode(1)
        .stderr("bun: no matches found: a?*\n")
        .runAsTest("injected ? is literal");

      TestBuilder.command`echo ${"!keep"}*`
        .ensureTempDir()
        .file("keep.txt", "")
        .file("other.txt", "")
        .file("!keep1.txt", "")
        .stdout(out => {
          expect(out).toContain("!keep1.txt");
          expect(out).not.toContain("other.txt");
          // `!keep1.txt` does not contain the substring `keep.txt`, so this
          // asserts the un-negated `keep.txt` fixture was not matched.
          expect(out).not.toContain("keep.txt");
        })
        .runAsTest("injected leading ! does not negate");

      TestBuilder.command`echo a${"[bc]"}*`
        .ensureTempDir()
        .file("ab.txt", "")
        .file("ac.txt", "")
        .file("a[bc].txt", "")
        .stdout(out => {
          expect(out).toContain("a[bc].txt");
          expect(out).not.toContain("ab.txt");
          expect(out).not.toContain("ac.txt");
        })
        .runAsTest("injected [...] is literal");

      TestBuilder.command`echo ${"foo"}*`
        .ensureTempDir()
        .file("foo1.txt", "")
        .file("foo2.txt", "")
        .file("bar.txt", "")
        .stdout(out => {
          expect(out).toContain("foo1.txt");
          expect(out).toContain("foo2.txt");
          expect(out).not.toContain("bar.txt");
        })
        .runAsTest("plain interpolation followed by a literal * still globs");

      TestBuilder.command`echo **/*.txt`
        .ensureTempDir()
        .file("a.txt", "")
        .directory("sub")
        .file("sub/b.txt", "")
        .stdout(out => {
          expect(out.replaceAll("\\", "/")).toContain("sub/b.txt");
        })
        .runAsTest("literal ** still recurses");

      // A run of interpolated `!` longer than the matcher's brace-nesting
      // limit (10) must still match literally: neutralizing every `!` as its
      // own `{!}` group used to overflow the brace stack and turn the whole
      // word into "no matches found".
      const bangRun = Buffer.alloc(11, "!").toString();

      TestBuilder.command`echo prefix${bangRun}*`
        .ensureTempDir()
        .file(`prefix${bangRun}x.txt`, "")
        .file("prefixy.txt", "")
        .stdout(out => {
          expect(out).toContain(`prefix${bangRun}x.txt`);
          expect(out).not.toContain("prefixy.txt");
        })
        .runAsTest("long run of injected ! inside a word stays literal");

      TestBuilder.command`echo ${bangRun}keep*`
        .ensureTempDir()
        .file(`${bangRun}keep1.txt`, "")
        .file("keep2.txt", "")
        .stdout(out => {
          expect(out).toContain(`${bangRun}keep1.txt`);
          expect(out).not.toContain("keep2.txt");
        })
        .runAsTest("long leading run of injected ! stays literal");

      // `Bun.Glob` has extglob groups. In the shell, parentheses in a word are always data.
      for (const injected of ["@()!(zzz)", "!(zzz)", "a!(zzz)", "@(a|aa|b)", "+(a)", "?(a)a", "*(a)", "*(a|b)"]) {
        TestBuilder.command`echo ${injected}/f.*`
          .ensureTempDir()
          .directory("a")
          .file("a/f.txt", "")
          .directory("aa")
          .file("aa/f.txt", "")
          .directory("b")
          .file("b/f.txt", "")
          .exitCode(1)
          .stderr(`bun: no matches found: ${injected}/f.*\n`)
          .runAsTest(`injected ${injected} is literal`);
      }

      TestBuilder.command`V=${"@()!(zzz)"}; echo "$V"/f.* || echo $(echo ${"+(a)"})/f.*`
        .ensureTempDir()
        .directory("a")
        .file("a/f.txt", "")
        .exitCode(1)
        .stderr("bun: no matches found: @()!(zzz)/f.*\nbun: no matches found: +(a)/f.*\n")
        .runAsTest("an extglob group from a variable or a command substitution is literal");

      const withParentheses = (out: string) => expect(out.replaceAll("\\", "/")).toBe("c++(old)/f.ts\n");
      const inFolderWithParentheses = (builder: ReturnType<typeof TestBuilder.command>) =>
        builder.ensureTempDir().directory("c++(old)").file("c++(old)/f.ts", "").directory("c").file("c/f.ts", "");

      inFolderWithParentheses(TestBuilder.command`echo ${"c++(old)"}/*.ts`)
        .stdout(withParentheses)
        .runAsTest("an interpolated folder name with parentheses still matches that folder");
      inFolderWithParentheses(TestBuilder.command`echo "c++(old)"/*.ts`)
        .stdout(withParentheses)
        .runAsTest("a double-quoted folder name with parentheses still matches that folder");
      inFolderWithParentheses(TestBuilder.command`echo 'c++(old)'/*.ts`)
        .stdout(withParentheses)
        .runAsTest("a single-quoted folder name with parentheses still matches that folder");

      test.skipIf(isWindows)("a quoted name with parentheses that is a symlink to a folder still expands", async () => {
        using dir = tempDir("bunshell-symlink-parentheses", { "real/f.ts": "" });
        symlinkSync("real", join(String(dir), "Dropbox (Personal)"));
        const { stdout, exitCode } = await $`echo "Dropbox (Personal)"/f.* ${"Dropbox (Personal)"}/*.ts`
          .cwd(String(dir))
          .nothrow()
          .quiet();
        expect(stdout.toString()).toBe("Dropbox (Personal)/f.ts Dropbox (Personal)/f.ts\n");
        expect(exitCode).toBe(0);
      });

      TestBuilder.command`echo *"(1)".ts`
        .ensureTempDir()
        .file("g(1).ts", "")
        .file("g1.ts", "")
        .file("1.ts", "")
        .stdout("g(1).ts\n")
        .runAsTest("a literal * before quoted parentheses isn't an extglob group");
    });

    test("glob on a nonexistent absolute directory does not crash the process", async () => {
      const missing = join(tmpdirSync(), "does-not-exist").replaceAll("\\", "/");
      const script = `
        import { $ } from "bun";
        const missing = ${JSON.stringify(missing)};
        const results = [];

        {
          const r = await $\`echo \${missing}/*\`.nothrow().quiet();
          results.push({ exitCode: r.exitCode, stderr: r.stderr.toString() });
        }

        try {
          await $\`echo \${missing}/*\`.quiet();
          results.push({ threw: false });
        } catch (e) {
          results.push({ threw: true, exitCode: e.exitCode, stderr: e.stderr.toString() });
        }

        {
          const r = await $\`FOO=\${missing}/*; echo $FOO\`.nothrow().quiet();
          results.push({ exitCode: r.exitCode, stdout: r.stdout.toString() });
        }

        console.log(JSON.stringify(results));
      `;
      await using proc = Bun.spawn({
        cmd: [bunExe(), "-e", script],
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual([
        { exitCode: 1, stderr: `bun: no matches found: ${missing}/*\n` },
        { threw: true, exitCode: 1, stderr: `bun: no matches found: ${missing}/*\n` },
        { exitCode: 0, stdout: `${missing}/*\n` },
      ]);
      expect(exitCode).toBe(0);
    });

    test.if(isPosix && !isRoot)("glob over an unreadable directory reports the real error", async () => {
      await using dir = tempDir("glob-eacces", { "placeholder.txt": "" });
      const noaccess = join(dir, "noaccess").replaceAll("\\", "/");
      mkdirSync(noaccess);
      chmodSync(noaccess, 0o000);
      try {
        const { stderr, exitCode } = await $`echo ${noaccess}/*`.quiet().nothrow();
        expect(stderr.toString()).toContain(`bun: Permission denied: ${noaccess}`);
        expect(stderr.toString()).not.toContain("no matches found");
        expect(exitCode).toBe(1);

        const assign = await $`FOO=${noaccess}/*; echo $FOO`.quiet().nothrow();
        expect(assign.stderr.toString()).toBe("");
        expect(assign.stdout.toString()).toBe(`${noaccess}/*\n`);
        expect(assign.exitCode).toBe(0);
      } finally {
        chmodSync(noaccess, 0o755);
      }
    });
  });

  describe("brace expansion", () => {
    function doTest(pattern: string, expected: string) {
      test(pattern, async () => {
        const { stdout } = await $`echo ${{ raw: pattern }} `;
        expect(stdout.toString()).toEqual(`${expected}\n`);
      });
    }

    describe("concatenated", () => {
      doTest("{a,b,c}{d,e,f}", "ad ae af bd be bf cd ce cf");
    });

    describe("nested", () => {
      doTest("{a,b,{c,d}}", "a b c d");
      doTest("{a,b,{c,d,{e,f}}}", "a b c d e f");
      doTest("{a,{b,{c,d}}}", "a b c d");
      doTest("{a,b,HI{c,e,LMAO{d,f}Q}}", "a b HIc HIe HILMAOdQ HILMAOfQ");
      doTest("{a,{b,c}}{1,2,3}", "a1 a2 a3 b1 b2 b3 c1 c2 c3");
      doTest("{a,{b,c}HEY,d}{1,2,3}", "a1 a2 a3 bHEY1 bHEY2 bHEY3 cHEY1 cHEY2 cHEY3 d1 d2 d3");
      doTest("{a,{b,c},d}{1,2,3}", "a1 a2 a3 b1 b2 b3 c1 c2 c3 d1 d2 d3");

      doTest(
        "{a,b,HI{c,e,LMAO{d,f}Q}}{1,2,{3,4},5}",
        "a1 a2 a3 a4 a5 b1 b2 b3 b4 b5 HIc1 HIc2 HIc3 HIc4 HIc5 HIe1 HIe2 HIe3 HIe4 HIe5 HILMAOdQ1 HILMAOdQ2 HILMAOdQ3 HILMAOdQ4 HILMAOdQ5 HILMAOfQ1 HILMAOfQ2 HILMAOfQ3 HILMAOfQ4 HILMAOfQ5",
      );

      doTest(
        `{1,{2,{3,{4,{5,{6,{7,{8,{9,{10,{11,{12,{13,{14,{15,{16,{17}}}}}}}}}}}}}}}}}`,
        "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 {17}",
      );
    });

    test("command", async () => {
      const { stdout } = await $`{echo,a,b,c} {d,e,f}`;
      expect(stdout.toString()).toEqual("a b c d e f\n");
    });

    test("a word with more than 65535 tokens fails", async () => {
      const word = "{" + Array(32768).fill("a").join(",") + "}";
      const { stderr, exitCode } = await $`echo ${{ raw: word }}`.quiet().nothrow();
      expect(stderr.toString()).toBe("bun: unexpected token while expanding braces\n");
      expect(exitCode).toBe(1);
    });
  });

  describe("variables", () => {
    test("cmd_local_var", async () => {
      const { stdout } = await $`FOO=bar BOOP=1 ${BUN} -e "console.log(JSON.stringify(process.env))"`;
      const str = stdout.toString();
      expect(JSON.parse(str)).toEqual({
        ...bunEnv,
        FOO: "bar",
        BOOP: "1",
      });
    });

    test("expand shell var", async () => {
      const { stdout } = await $`FOO=bar BAR=baz; echo $FOO $BAR`;
      const str = stdout.toString();

      expect(str).toEqual("bar baz\n");
    });

    test("shell var", async () => {
      const { stdout } = await $`FOO=bar BAR=baz && BAZ=1 ${BUN} -e "console.log(JSON.stringify(process.env))"`;
      const str = stdout.toString();

      const procEnv = JSON.parse(str);
      expect(procEnv.FOO).toBeUndefined();
      expect(procEnv.BAR).toBeUndefined();
      expect(procEnv).toEqual({ ...bunEnv, BAZ: "1" });
    });

    test("export var", async () => {
      const buffer = Buffer.alloc(1 << 20);
      const buffer2 = Buffer.alloc(1 << 20);
      await $`export FOO=bar && BAZ=1 ${BUN} -e "console.log(JSON.stringify(process.env))" > ${buffer} && BUN_TEST_VAR=1 ${BUN} -e "console.log(JSON.stringify(process.env))" > ${buffer2}`;

      const str1 = stringifyBuffer(buffer);
      const str2 = stringifyBuffer(buffer2);

      console.log("Str1", str1);

      let procEnv = JSON.parse(str1);
      expect(procEnv).toEqual({ ...bunEnv, BAZ: "1", FOO: "bar" });
      procEnv = JSON.parse(str2);
      expect(procEnv).toEqual({
        ...bunEnv,
        FOO: "bar",
        BUN_TEST_VAR: "1",
      });
    });

    test("a variable of one command takes the place of the exported one, for that command alone", async () => {
      // Every entry that the child got, also the second for one name.
      const entries = `${BUN} -e ${$.escape(`
        const { readFileSync } = require("fs");
        const entries = process.platform === "linux"
          ? readFileSync("/proc/self/environ", "utf8").split("\\0")
          : Object.entries(process.env).map(entry => entry.join("="));
        console.log(JSON.stringify(entries.filter(entry => /^(SET|UNSET)=/.test(entry)).sort()));
      `)}`;
      const cmd = { raw: entries };
      const { stdout, stderr, exitCode } =
        await $`SET=new UNSET=new ${cmd}; ${cmd}; SET=newer ${cmd}; (UNSET=new ${cmd}; ${cmd}); UNSET=$(UNSET=inner ${cmd}) true; ${cmd}`
          .env({ ...bunEnv, SET: "old" })
          .quiet()
          .nothrow();
      expect({ stdout: stdout.toString().trim().split("\n"), stderr: stderr.toString(), exitCode }).toEqual({
        stdout: [
          `["SET=new","UNSET=new"]`,
          `["SET=old"]`,
          `["SET=newer"]`,
          `["SET=old","UNSET=new"]`,
          `["SET=old"]`,
          `["SET=old"]`,
        ],
        stderr: "",
        exitCode: 0,
      });
    });

    test("export NAME takes the value that its own command gives to NAME", async () => {
      const print = { raw: `${$.escape(BUN)} -p 'process.env.VAR'` };
      const { stdout, stderr, exitCode } =
        await $`VAR=1 export VAR; ${print}; echo $VAR; VAR=2 export VAR; ${print}; VAR=3 export VAR=4; ${print}`
          .env(bunEnv)
          .quiet()
          .nothrow();
      expect({ stdout: stdout.toString(), stderr: stderr.toString(), exitCode }).toEqual({
        stdout: "1\n1\n2\n4\n",
        stderr: "",
        exitCode: 0,
      });
    });

    test("syntax edgecase", async () => {
      const buffer = new Uint8Array(1 << 20);
      const shellProc = await $`FOO=bar BUN_TEST_VAR=1 ${BUN} -e "console.log(JSON.stringify(process.env))"> ${buffer}`;

      const str = stringifyBuffer(buffer);

      const procEnv = JSON.parse(str);

      expect(procEnv).toEqual({ ...bunEnv, BUN_TEST_VAR: "1", FOO: "bar" });
    });

    // `${` in a JS template literal starts an interpolation, so `{ raw }` carries a form to the shell.
    const raw = (src: string) => TestBuilder.command`${{ raw: src }}`;
    const run = async (src: string, env: Record<string, string | undefined> = bunEnv) => {
      const { stdout, stderr, exitCode } = await $`${{ raw: src }}`.env(env).nothrow();
      return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
    };
    // Each row is a script that runs on its own: what it prints, what it writes to stderr, and its exit code.
    const expectRows = async (rows: [script: string, stdout: string, stderr?: string, exitCode?: number][]) => {
      const results: [string, Awaited<ReturnType<typeof run>>][] = [];
      for (const [script] of rows) results.push([script, await run(script)]);
      expect(results).toEqual(
        rows.map(([script, stdout, stderr = "", exitCode = 0]) => [script, { stdout, stderr, exitCode }]),
      );
    };
    // Each row is a word and the arguments that it gives. All the words are in one command, after `E=; S="a b"`,
    // with /home/user as the home directory.
    const expectFields = async (rows: [word: string, fields: string[]][], cwd = process.cwd()) => {
      const words = { raw: rows.map(([word]) => word).join(" @@ ") };
      const { stdout, stderr } = await $`E=; S="a b"; ${BUN} -e ${printArgs} -- ${words}`
        .cwd(cwd)
        .env({ ...bunEnv, HOME: "/home/user", USERPROFILE: "/home/user" })
        .quiet();
      expect(stderr.toString()).toBe("");
      const fields: string[][] = [[]];
      for (const arg of JSON.parse(stdout.toString())) arg === "@@" ? fields.push([]) : fields.at(-1)!.push(arg);
      expect(rows.map(([word], i) => [word, fields[i]])).toEqual(rows);
    };

    describe("${NAME}", () => {
      test("expands like $NAME", async () => {
        await expectRows([
          ['FOO=bar; FOObar=no; echo ${FOO} "${FOO}" a${FOO}b ${FOO}bar', "bar bar abarb barbar\n"],
          ['FOO="a  b"; echo "x ${FOO} y"', "x a  b y\n"],
          ["FOO=a; BAR=b; echo ${FOO}${BAR}$FOO a${U}b", "aba ab\n"],
          ["A_1=v; _b=w; echo ${A_1} ${_b} ${A_1:+set} ${#_b} ${_b%w}. ${A_1x:-none}", "v w set 1 . none\n"],
          ["echo '${FOO}' \\${FOO}", "${FOO} ${FOO}\n"],
          ["echo ${FOO}; FOO=bar; echo ${FOO}; FOO=b; echo ${FOO}", "\nbar\nb\n"],
          ["FOO=a; (FOO=b; echo ${FOO}); echo ${FOO}", "b\na\n"],
          ["FOO=bar; echo $(echo ${FOO}) `echo ${FOO}`", "bar bar\n"],
          ["FOO=bar; BAR=${FOO}; echo $BAR", "bar\n"],
          ["FOO=echo; ${FOO} hi", "hi\n"],
          ["FOO=bar; echo ${FOO}{a,b} {${FOO},c} {a,b}", "bara barb bar c a b\n"],
          ["FOO=bar; [[ -n ${FOO} ]] && [[ ${FOO} == bar ]] && echo yes", "yes\n"],
          ["[[ -n ${U} ]]", "", "", 1],
        ]);
      });

      raw("FOO=bar; echo hi > out_${FOO}.txt")
        .ensureTempDir()
        .fileEquals("out_bar.txt", "hi\n")
        .runAsTest("in a redirect target");
      raw("mkdir sub && cd sub && echo ${PWD} && echo $PWD")
        .ensureTempDir()
        .stdout(stdout => {
          const [braced, bare] = stdout.split("\n");
          expect(braced).toEndWith("sub");
          expect(braced).toBe(bare);
        })
        .runAsTest("${PWD} after cd");

      test("is one argument, also when it is empty in double quotes", async () => {
        await expectFields([
          ['"${S}" x${S}y ${S}', ["a b", "xa by", "a b"]],
          ['a "${U}" "${E}" "${9}" b ${U} ${E} ${9} c', ["a", "", "", "", "b", "c"]],
        ]);
      });

      // A `.bun.sh` file gets the arguments that follow its name.
      TestBuilder.command`${BUN} run ./positional.bun.sh a.tar.gz b "" d e f g h i ten`
        .ensureTempDir()
        .file(
          "positional.bun.sh",
          [
            'echo "${1} ${9} ${10} ${11:-none} ${3:-empty} [${3-unset}] ${12+set}."',
            'echo "${#1} ${#10} ${#3} ${#11}"',
            'echo "${1%.*} ${1%%.*} ${1#*.} ${1##*.} ${10%n}"',
            '[[ ${0} == $0 ]] && echo "${0:+zero}"',
            "echo ${2:+two words} ${1:=x} ${1:?} ${1?}",
            "echo ${11:=x}",
            "echo not reached",
          ].join("\n"),
        )
        .stdout(
          "a.tar.gz i ten none empty [] .\n8 3 0 0\na.tar a tar.gz gz te\nzero\ntwo words a.tar.gz a.tar.gz a.tar.gz\n",
        )
        .stderr("bun: $11: cannot assign in this way\n")
        .exitCode(1)
        .runAsTest("a positional parameter");
      TestBuilder.command`${BUN} run ./assign.bun.sh`
        .ensureTempDir()
        .file("assign.bun.sh", "echo ${1:=x}\necho not reached\n")
        .stderr("bun: $1: cannot assign in this way\n")
        .exitCode(1)
        .runAsTest("${1:=x} is an error");
    });

    test("${#NAME} is the number of characters of the value", async () => {
      await expectRows([
        ['X=héllo; E=; echo ${#X} ${#E} ${#U} "${#X}" a${#X}b', "5 0 0 5 a5b\n"],
        ['X="a b  c"; Y=日本語; Z=😀; echo ${#X} ${#Y} ${#Z}', "6 3 1\n"],
        ["X=abc; Y=${#X}; echo $Y; [[ ${#X} == 3 ]] && echo yes; echo $(( ${#X} + 1 ))", "3\nyes\n4\n"],
      ]);
    });

    test("${NAME#pattern} and ${NAME%pattern} take a part of the value away", async () => {
      await expectRows([
        [
          "X=a/b/c.tar.gz; echo ${X#*/} ${X##*/} ${X%.*} ${X%%.*} ${X%/*} ${X#a/} ${X%gz} ${X#nomatch}",
          "b/c.tar.gz c.tar.gz a/b/c.tar a/b/c a/b b/c.tar.gz a/b/c.tar. a/b/c.tar.gz\n",
        ],
        ["X=abcabc; echo ${X#*b} ${X##*b} ${X%b*} ${X%%b*} ${X#a*c} ${X##a*c}.", "cabc c abca a abc .\n"],
        [
          'X=abc; echo "[${X#abc}] [${X%abc}] [${X#*}] [${X##*}] [${X%*}] [${X%%*}] [${X#}] [${U%a}]"',
          "[] [] [abc] [] [abc] [] [abc] []\n",
        ],
        // Double quotes around the form do not quote the pattern. Double quotes in it do.
        ['X=a.b.c; echo "${X%.*}" "${X%%.*}" "${X#*.}" "${X##*.}" "${X%"."*}" "${X%"*"}"', "a.b a b.c c a.b a.b.c\n"],
        // The double quotes around a form do not quote its pattern: quotes in it and a `~` are what they are
        // with no quotes around the form.
        [
          'X=file.txt; echo "${X%\'.txt\'}" ${X%\'.txt\'} "${X%".txt"}" "${X%.t"x"t}" "${X%\'*\'}"',
          "file file file file file.txt\n",
        ],
        ['HOME=/home/user; T=/home/user/x; echo "${T#~/}" ${T#~/} "${T#"~"/}"', "x x /home/user/x\n"],
        // A backslash quotes a character of the pattern, also in a form in double quotes.
        ['X=a.txt; Y="ab*"; echo "${X%\\.txt}" ${X%\\.txt} "${Y%\\*}" ${Y%\\*} "${Y%"\\*"}"', "a a ab ab ab*\n"],
        // Only a `*` that the pattern itself has, outside quotes, is a wildcard.
        [
          "X='a*b*c'; P='*'; echo ${X%\"*\"c} ${X%'*'c} ${X%\\*c} ${X%$P*} ${X#a$P} ${X%$(echo '*')c} ${X%*c}",
          "a*b a*b a*b a*b b*c a*b a*b*\n",
        ],
        ["X=abc; Y='a?c[d]'; echo ${X#?} ${X%[c]} ${Y#a?} ${Y%[d]}", "abc abc c[d] a?c\n"],
        ["X=aXbXc; Y=X; echo ${X#*$Y} ${X##*$Y} ${X%$Y*} ${X%%${Y}*} ${X#*${U:-X}}", "bXc c aXb a bXc\n"],
        // The value is one argument, as that of $NAME is.
        [
          'X="a b  c"; for i in ${X% *} "${X#* }"; do echo "[$i]"; done; V=${X%% *}; echo "[$V]"; [[ ${X##* } == c ]] && echo yes',
          "[a b ]\n[b  c]\n[a]\nyes\n",
        ],
      ]);
    });

    describe("${NAME<op>word}", () => {
      // The result for a parameter that is not set, is empty, or is `v`. `!`: the form fails and ends the script.
      const results: Record<string, [string, string, string]> = {
        ":-": ["w", "w", "v"],
        "-": ["w", "", "v"],
        ":+": ["", "", "w"],
        "+": ["", "w", "w"],
        ":=": ["w", "w", "v"],
        "=": ["w", "", "v"],
        ":?": ["!", "!", "v"],
        "?": ["!", "", "v"],
      };
      const cells = Object.entries(results).flatMap(([op, byState], row) =>
        (["unset", "empty", "set"] as const).map((state, column) => {
          const name = `SHELL_TEST_P${row}${column}`;
          const result = byState[column];
          return {
            id: `${op} ${state}`,
            name,
            setup: state === "unset" ? "" : `${name}=${state === "set" ? "v" : ""}; `,
            form: "${" + name + op + "w}",
            result,
            // The value of the parameter after the form.
            after: op.endsWith("=") && result === "w" ? "w" : state === "set" ? "v" : "",
          };
        }),
      );

      test.each<[string, (form: string, result: string) => string, (result: string) => string]>([
        ["an argument", form => `echo .${form}.`, result => `.${result}.`],
        ["an argument in double quotes", form => `echo ".${form}."`, result => `.${result}.`],
        ["an assignment value", form => `VALUE=${form}; echo "[$VALUE]"`, result => `[${result}]`],
        ["a [[ ]] operand", (form, result) => `[[ .${form}. == .${result}. ]] && echo yes`, () => "yes"],
      ])("every operator in %s", async (_place, command, shown) => {
        const passing = cells.filter(cell => cell.result !== "!");
        const script = passing
          .map(cell => `${cell.setup}${command(cell.form, cell.result)}; echo "${cell.id} [$${cell.name}]"`)
          .join("\n");
        expect(await run(script)).toEqual({
          stdout: passing.map(cell => `${shown(cell.result)}\n${cell.id} [${cell.after}]\n`).join(""),
          stderr: "",
          exitCode: 0,
        });
        // A `?` that fails ends its script.
        for (const cell of cells.filter(cell => cell.result === "!")) {
          expect([cell.id, await run(`${cell.setup}${command(cell.form, "w")}; echo not reached`)]).toEqual([
            cell.id,
            { stdout: "", stderr: `bun: ${cell.name}: w\n`, exitCode: 1 },
          ]);
        }
      });

      test("where a form can be", async () => {
        await expectRows([
          ["C=echo; ${U:-$C} hi; ${C:+echo} ho; ${U:-echo a} b", "hi\nho\na b\n"],
          ['VALUE=${U:-a  b}; echo "[$VALUE]"; export EXPORTED=${U:- c }; echo "[$EXPORTED]"', "[a  b]\n[ c ]\n"],
          [
            '[[ ${U:-a b} == "a b" ]] && [[ ${U:-x $(echo a b)} == "x a b" ]] && [[ -n ${U:- } ]] && [[ -z ${U:-} ]] && echo yes',
            "yes\n",
          ],
          ['for i in ${U:-a b} "${U:-c d}" x${U:- y }z; do echo "[$i]"; done', "[a]\n[b]\n[c d]\n[x]\n[y]\n[z]\n"],
          [
            "if [[ ${U:-yes} == yes ]]; then echo then; else echo else; fi; if ${U:-false}; then echo then; else echo else; fi",
            "then\nelse\n",
          ],
          ['N=; while [[ ${N:-0} != 00 ]]; do N=${N}0; echo "n=$N"; done', "n=0\nn=00\n"],
          ['echo $(echo ${U:-a b}) "$(echo "${U:-c  d}")" `echo ${U:-e}`', "a b c  d e\n"],
          [
            'N=5; echo $(( ${N:-1} + 1 )) $(( ${U:-1} + 1 )) $((${U:-2}*${N:-3})) "$(( ${#N} + 1 ))" $(( ${U:=4} + 1 )) $U',
            "6 2 10 2 5 4\n",
          ],
          // What a form gives to an expression is one number, also when it is the word that the script has.
          [
            'Y="z=9"; z=1; echo $(( ${U:-$Y} )); echo "z=$z"',
            "z=1\n",
            'bun: z=9: not an integer (error token is "z=9")\n',
          ],
          [
            "i=3; echo $(( ${U:-i + 1} )); echo after",
            "after\n",
            'bun: i + 1: not an integer (error token is "i + 1")\n',
          ],
          [
            "i=3; echo $(( ${U:-$((i + 1))} )) $(( ${U:-$(echo 2)} * 2 )) $(( ${i:+$i} + ${#i} )) $(( ${i%3}1 ))",
            "4 4 4 1\n",
          ],
          // A `)` in the word does not end the expression.
          ["N=5; echo $(( ${N:-)} + 1 )) $(( (${N:-))} + 1) * 2 )) $(( ${U:-$(echo 3)} * 2 ))", "6 12 6\n"],
        ]);
      });

      raw('echo hi > out_${U:-a}.txt; S=b; echo hi > out_${S:+c}.txt; echo hi > "${U:-a b}"')
        .ensureTempDir()
        .fileEquals("out_a.txt", "hi\n")
        .fileEquals("out_c.txt", "hi\n")
        .fileEquals("a b", "hi\n")
        .runAsTest("in a redirect target");
      raw("echo hi > ${U:-a b}")
        .ensureTempDir()
        .exitCode(1)
        .stderr("bun: ambiguous redirect: at `echo`\n")
        .doesNotExist("a")
        .runAsTest("a redirect target of two words is ambiguous");

      test("in the value of export and of an assignment before a command", async () => {
        const printEnv = "console.log(JSON.stringify([process.env.SHELL_TEST_A, process.env.SHELL_TEST_B]))";
        const assign = { raw: "export SHELL_TEST_A=${U:-a  b}; SHELL_TEST_B=${U:- c }" };
        expect(await $`${assign} ${BUN} -e ${printEnv}`.json()).toEqual(["a  b", " c "]);
      });

      describe("the word", () => {
        test("unquoted blanks end an argument", async () => {
          await expectFields([
            ["${U:-a b}", ["a", "b"]],
            ["${U:-  a\tb  }", ["a", "b"]],
            ["${U:-a\nb}", ["a", "b"]],
            ["pre${U:- a }post", ["pre", "a", "post"]],
            ["x${U:-a b}y${U:-c d}z", ["xa", "byc", "dz"]],
            ["${U:-a}${U:-b c}d", ["ab", "cd"]],
            ["${U:-}", []],
            ["${U:- }", []],
            ["x${U:-}y", ["xy"]],
            ["x${U:-b }", ["xb"]],
            ["${U:-a }${U:-}", ["a"]],
            ["${E:+a}${U:- b}", ["b"]],
            // An expansion to nothing beside the blanks is no argument.
            ["pre${U:- a $E}post", ["pre", "a", "post"]],
            ["x${U:- $E }y", ["x", "y"]],
            ["x=${U:-$E y}", ["x=", "y"]],
            ["a${U:-${V:- b}}", ["a", "b"]],
            ["${U:-${V:-b }}c", ["b", "c"]],
            ["${S:+x y}", ["x", "y"]],
            ["${S:+--flag $S}", ["--flag", "a b"]],
            ["${E:+--flag $E}", []],
            ["${U-a b}", ["a", "b"]],
            ["${E+ a  b }", ["a", "b"]],
          ]);
        });

        test("quotes and escapes keep blanks", async () => {
          await expectFields([
            ['"${U:-a  b}"', ["a  b"]],
            ['"pre ${U:-a  b} post"', ["pre a  b post"]],
            ["${U:-'a b' \"c d\" e\\ f}", ["a b", "c d", "e f"]],
            ['${U:-a"b c"d e}', ["ab cd", "e"]],
            ['${U:-a}" "${U:-b}', ["a b"]],
            ["${U:-a\\ }b", ["a b"]],
            ["${U:- \\ }", [" "]],
            ['"${U:-a "b  c" d}"', ["a b  c d"]],
            ["\"${U:-'a  b'}\"", ["'a  b'"]],
            ['${S+"$S"}', ["a b"]],
          ]);
        });

        test('a "" is an empty argument', async () => {
          await expectFields([
            ['${U:-""}', [""]],
            ["${U:-''}", [""]],
            ["${U:-''}x", ["x"]],
            ['${U:-"" b}', ["", "b"]],
            ['${U:-a "" b}', ["a", "", "b"]],
            ['${U:-"" ""}', ["", ""]],
            ['${U:-"" }', [""]],
            ['${U:-$E ""}', [""]],
            // Double quotes with nothing but a variable in them too.
            ['${U:-"$E"}', [""]],
            ['${U:-a "$E" b}', ["a", "", "b"]],
            ['${U-"$E$E"}', [""]],
            ['${U:-"${E}"}', [""]],
            ['${S:+"$E"}', [""]],
            ['${E:+"$E"}', []],
            ['""${U:- a}', ["", "a"]],
            ['${U:-a }""', ["a", ""]],
            ['${S:+""}', [""]],
          ]);
        });

        test("a form in double quotes that expands to nothing is one empty argument", async () => {
          const quoted =
            '"${U:-}" "${U-}" "${E:-}" "${E-x}" "${9:-}" "${U:+x}" "${U+x}" "${E:+x}" "${E+}" "${E=x}" "${E?x}" ' +
            '"${SHELL_TEST_A:=}" "${SHELL_TEST_B=}" "${U#x}" "${U%%x}" "${10}" "${U:-$U}" "${U:-${U}}" "${U:-$(true)}" ' +
            '"${U:-""}" ${U:-"$(true)"} "${U:-}"""';
          await expectFields(quoted.split(" ").map(form => [form, [""]]));
          // Without the quotes it is no argument.
          const bare = "${U:-} ${E-x} ${U:+x} ${E+} ${E=x} ${E?x} ${U#x} ${10} ${U:-$U} ${U:-$(true)}";
          await expectFields(bare.split(" ").map(form => [form, []]));
        });

        test("the value of a parameter is one argument", async () => {
          await expectFields([
            ["${S:-d}", ["a b"]],
            ["${S:+$S}", ["a b"]],
            ["${U:-$S}", ["a b"]],
            ["${U:-x$S y}", ["xa b", "y"]],
          ]);
        });

        test("a $(...), a $((...)) and a nested form", async () => {
          await expectFields([
            ["${U:-$(echo c d)}", ["c", "d"]],
            ['"${U:-$(echo "c  d")}"', ["c  d"]],
            ["${U:-`echo e`}", ["e"]],
            ["pre${U:-$(echo q r)}post", ["preq", "rpost"]],
            ["${U:- $(echo s) }post", ["s", "post"]],
            ["${U:-$((1 + 2)) x}", ["3", "x"]],
            ["${U:-${V:-z w}}", ["z", "w"]],
            ["${U:-${V:-${W:-deep}}}", ["deep"]],
            ["${U:-${E:+no}${V:-yes}}", ["yes"]],
            ["${U:-${S%b}c}", ["a c"]],
            ['"${U:-${V:-a  b}}"', ["a  b"]],
          ]);
        });

        raw("S=1; echo ${S:-$(touch s1)} ${S:=$(touch s2)} ${S:?$(touch s3)} ${U:+$(touch u1)} ${U:-$(touch used)}.")
          .ensureTempDir()
          .stdout("1 1 1 .\n")
          .doesNotExist("s1")
          .doesNotExist("s2")
          .doesNotExist("s3")
          .doesNotExist("u1")
          .fileEquals("used", "")
          .runAsTest("a $(...) runs only when the word is used");

        test("operators and braces are text, and the first } ends the form", async () => {
          await expectFields([
            ["${U:-a;b|c&d>e<f(g)#h}", ["a;b|c&d>e<f(g)#h"]],
            ['"${U:-;}"', [";"]],
            ["${U:-{a,b}}", ["{a,b}"]],
            ["${U:-a}b}", ["ab}"]],
            ['${U:-"}"}', ["}"]],
            ["${U:-'}'}", ["}"]],
            ["${U:-a\\}b}", ["a}b"]],
            ['"${U:-a\\}b}"', ["a}b"]],
            ['"${U:-"}"}"', ["}"]],
            // In a form in double quotes a `'` is text.
            ["\"${U:-'}'}\"", ["''}"]],
            ["${U:-\\$S}", ["$S"]],
            ["${U:-a\\\nb}", ["ab"]],
          ]);
        });

        test("a tilde that starts the word is the home directory", async () => {
          await expectFields([
            ["${U:-~}", ["/home/user"]],
            ["${U:-~/a}", ["/home/user/a"]],
            ["a${U:-~}", ["a/home/user"]],
            ["${S:+~/x}", ["/home/user/x"]],
            ["${U:-~/bin ~/lib}", ["/home/user/bin", "~/lib"]],
            ['"${U:-~/a}"', ["~/a"]],
            ["${U:-a~}", ["a~"]],
            ["${U:-~abc}", ["~abc"]],
            ["${U:-~ b}", ["~", "b"]],
            ['${U:-"~"}', ["~"]],
            ["${U:-'~/a'}", ["~/a"]],
            ["${SHELL_TEST_A:=~/x}", ["/home/user/x"]],
            ["$SHELL_TEST_A", ["/home/user/x"]],
            ["~/x${U:- ~/y}", ["/home/user/x", "~/y"]],
            ["~/.cache${HOME:+ force}", ["/home/user/.cache", "force"]],
          ]);
        });

        test("a * in a word is text, and a brace group in it is too", async () => {
          using dir = tempDir("shell-word-glob", { "a.txt": "", "b.txt": "", "src/x.ts": "" });
          await expectFields(
            [
              ["${U:-*.txt}", ["*.txt"]],
              ['"${U:-*.txt}"', ["*.txt"]],
              ["${U:-a.*}", ["a.*"]],
              ["${U:-*}", ["*"]],
              ["${U:-src/*.ts}", ["src/*.ts"]],
              ["${U:-$(echo src)/*.ts}", ["src/*.ts"]],
              ["${U:-*.none}", ["*.none"]],
              ["${U:-{a,b}", ["{a,b"]],
              ["${U:-a,b}", ["a,b"]],
              // Outside the form, in the same argument, they are syntax.
              ["${U:-a}.*", ["a.txt"]],
              ["${U:-a b}.*", ["a", "b.txt"]],
              ["b*${U:-.txt}", ["b.txt"]],
              ["{a,${U:-b,c}}", ["a", "b,c"]],
              ["${U:-x}{a,b}", ["xa", "xb"]],
              ["{a,b}${U:-c}", ["ac", "bc"]],
              ["${U:-c d}{a,b}", ["c", "da", "db"]],
              // They expand only in the last argument that the word gives. sh expands them in each one.
              ["{a,b}${U:-c }", ["{a,b}c"]],
              ["*.txt${U:- x}", ["*.txt", "x"]],
              ["*.txt${U:- x}{c,d}", ["*.txt", "xc", "xd"]],
            ],
            String(dir),
          );
        });
      });

      test("= and := assign", async () => {
        await expectRows([
          ['echo ${A:=one} ${A:=two} $A; B=; echo "[${B=no}]" "[${B:=yes}]" $B', "one one one\n[] [yes] yes\n"],
          ["echo ${A:=${B:=inner}} $A $B; for i in 1 2; do echo ${C:=$i}; done", "inner inner inner\n1\n1\n"],
          // The value is the expanded word, as one string.
          ['S=1; true ${A:=$(echo a)  b$S ${S:+c}}; echo "$A"', "a  b1 c\n"],
          [
            'for i in ${A:=a  b} ${B:="c  d"} ${C:=*}; do echo "[$i]"; done; echo "[$A] [$B] [$C]"',
            "[a  b]\n[c  d]\n[*]\n[a  b] [c  d] [*]\n",
          ],
          [
            '(echo ${A:=sub}); echo $(echo ${B:=subst}) "[$A$B]"; echo ${C:=pipe} | cat; echo "[$C]"',
            "sub\nsubst []\npipe\n[]\n",
          ],
          ["echo ${9:=x}; echo not reached", "", "bun: $9: cannot assign in this way\n", 1],
        ]);
      });

      test("? and :? fail with a message", async () => {
        await expectRows([
          ["echo ${U?}", "", "bun: U: parameter not set\n", 1],
          ["E=; echo ${E:?}", "", "bun: E: parameter null or not set\n", 1],
          ["echo ${9:?}", "", "bun: 9: parameter null or not set\n", 1],
          ["E=; echo ${U:?need $E U  here}", "", "bun: U: need  U  here\n", 1],
          ['echo "${U:?need  $(echo that) U}"', "", "bun: U: need  that U\n", 1],
          ["S=1; E=; echo ${S:?no} ${S?no} [${E?no}] ${U:-${S:?no}} ${S:+${U:-ok}}", "1 1 [] 1 ok\n"],
        ]);
      });
    });

    describe("a failed ${NAME:?word} or a bad substitution", () => {
      const boom = "bun: U: boom\n";

      test("ends the script", async () => {
        await expectRows([
          ["echo a; echo ${U:?boom}; echo b", "a\n", boom, 1],
          ["echo a\necho ${U:?boom}\necho b", "a\n", boom, 1],
          ["echo a && echo ${U:?boom} && echo b", "a\n", boom, 1],
          ["echo ${U:?boom} || echo b; echo c", "", boom, 1],
          ["true ${U:?boom} ${U:?not this one}", "", boom, 1],
          ["if [[ ${U:?boom} == x ]]; then echo then; else echo else; fi; echo after", "", boom, 1],
          ["if true; then echo ${U:?boom}; echo then; else echo else; fi; echo after", "", boom, 1],
          ["if false; then echo then; else echo ${U:?boom}; echo else; fi; echo after", "", boom, 1],
          ["while [[ ${U:?boom} == x ]]; do echo body; done; echo after", "", boom, 1],
          ["until [[ ${U:?boom} == x ]]; do echo body; break; done; echo after", "", boom, 1],
          ["for i in ${U:?boom} 2; do echo $i; done; echo after", "", boom, 1],
          ["i=; while [[ $i != 111 ]]; do i=${i}1; echo $i; echo ${U:?boom}; done; echo after", "1\n", boom, 1],
          ["i=; until [[ $i == 111 ]]; do i=${i}1; echo $i; echo ${U:?boom}; done; echo after", "1\n", boom, 1],
          ["for i in 1 2 3; do echo $i; echo ${U:?boom}; done; echo after", "1\n", boom, 1],
          [
            "for i in 1 2; do for j in a b; do echo $i$j; echo ${U:?boom}; done; echo inner; done; echo after",
            "1a\n",
            boom,
            1,
          ],
          ["D=${U:?boom}; echo rm -rf $D/*", "", boom, 1],
          ["D=${U:?boom} echo cmd; echo after", "", boom, 1],
          ["A=1 B=${U:?boom} C=2; echo $A-$C", "", boom, 1],
          ["export D=${U:?boom}; echo after", "", boom, 1],
          ["${U:?boom} arg; echo after", "", boom, 1],
          ["echo ${U:-x${U:?boom}} after; echo after", "", boom, 1],
          ["echo $(( ${U:?boom} + 1 )); echo after", "", boom, 1],
          // Also when the message does not expand.
          ["echo ${U:?$((1/0))}; echo after", "", 'bun: 1/0: division by 0 (error token is "0")\n', 1],
          ['D=${U:?$((1/0))}; echo "[$D]" after', "", 'bun: 1/0: division by 0 (error token is "0")\n', 1],
          ["echo a && echo ${X/a/b} || echo or; echo after", "a\n", "bun: ${X/a/b}: bad substitution\n", 1],
          ["for i in 1 2; do echo $i ${X:1:2}; done; echo after", "", "bun: ${X:1:2}: bad substitution\n", 1],
          ['V="${X^^}"; echo after', "", "bun: ${X^^}: bad substitution\n", 1],
        ]);
      });

      raw("echo hi > ${U:?boom}.txt; echo after")
        .ensureTempDir()
        .exitCode(1)
        .stderr(boom)
        .doesNotExist(".txt")
        .runAsTest("in a redirect target");

      test("every form that Bun Shell does not have is a bad substitution", async () => {
        const forms =
          "${} ${X/a/b} ${X:1:2} ${X^^} ${X,,} ${!X} ${#} ${?} ${@} ${X[0]} ${X@Q} ${1x} ${X:} ${#X:-y} ${X:#a} ${X:%%a}";
        await expectRows(
          [...forms.split(" "), "${X/$(echo a)/b}"].map(form => [
            `echo ${form}; echo not reached`,
            "",
            `bun: ${form}: bad substitution\n`,
            1,
          ]),
        );
      });

      test("ends only its subshell, command substitution, pipeline member or job", async () => {
        const x = "bun: U: x\n";
        await expectRows([
          ["echo a; (echo ${U:?x}; echo not); echo b", "a\nb\n", x],
          ['X=$(echo ${U:?x}; echo not); echo "[$X]"', "[]\n", x],
          ["echo ${U:?x} | cat; echo after", "after\n", x],
          ["echo a | cat ${U:?x}; echo after", "after\n", x],
          ["(echo in; echo ${U:?x}; echo not) | cat; echo after", "in\nafter\n", x],
          ["for i in 1 2; do (echo ${U:?x}); echo $i; done", "1\n2\n", x + x],
          ["if (echo ${U:?x}); then echo then; else echo else; fi", "else\n", x],
          ["echo ${U:?x} & wait; echo after", "after\n", x],
          ["echo $(echo ${X^^}; echo not) after", "after\n", "bun: ${X^^}: bad substitution\n"],
          // Its status there is 1.
          ["(echo ${U:?x})", "", x, 1],
          ["true | echo ${U:?x}", "", x, 1],
        ]);
      });

      test("is not read in a command that does not run", async () => {
        await expectRows([
          ["false && echo ${X^^}; echo after", "after\n"],
          ["true || echo ${U:?x}; echo after", "after\n"],
          ["if false; then echo ${U:?x}; fi; echo after", "after\n"],
          ["S=1; echo ${S:-${U:?x}} ${U:+${X^^}} after", "1 after\n"],
          // Nor in a command that fails at a word in front of it.
          ["echo *.nomatch ${U:?x}; echo after", "after\n", "bun: no matches found: *.nomatch\n"],
          // Nor in the pattern for a parameter that has nothing to take a part of.
          ["E=; echo [${U#${V:?x}}] [${E%${X^^}}] [${U%$(echo x 1>&2)}]; echo after", "[] [] []\nafter\n"],
        ]);
      });

      test("rejects with a ShellError, and a template that is not awaited runs nothing", async () => {
        const guarded = { raw: "echo ${U:?boom}; echo b" };
        const error = await $`echo a; ${guarded}`
          .quiet()
          .throws(true)
          .catch(error => error);
        expect(error).toBeInstanceOf($.ShellError);
        expect({ exitCode: error.exitCode, stdout: error.stdout.toString(), stderr: error.stderr.toString() }).toEqual({
          exitCode: 1,
          stdout: "a\n",
          stderr: boom,
        });

        using dir = tempDir("shell-param-not-awaited", {});
        $`echo ran > ran.txt; ${guarded}`.cwd(String(dir));
        // Another script has run to its end, and this one has not started.
        await $`true`;
        expect(await Bun.file(join(String(dir), "ran.txt")).exists()).toBe(false);
      });
    });

    test("a ${ that no } ends is an error when the template is read, and nothing of the script runs", () => {
      const scripts = ["echo ${U:-x", "echo ${U", "echo ${", 'echo "${U:-x"', "echo ${U:-'}'", "echo ${U:-\\}"];
      scripts.push("echo ${#U", "echo ${U%x", "echo ${X/a/b", "echo ${U:-${V:-x}", "echo ran; true ${U:?");
      for (const script of scripts) {
        expect(() => void $`${{ raw: script }}`).toThrow("Unclosed parameter expansion");
      }
    });

    test("forms nest to the depth of $(...)", async () => {
      const repeat = (text: string, count: number) => Buffer.alloc(text.length * count, text).toString();
      const nested = (depth: number) => ({ raw: repeat("${U:-", depth) + "x" + repeat("}", depth) });
      // A form counts as one level of $(...).
      const inSubst = (depth: number) => ({ raw: repeat("$(echo ", depth) + "${U:-x}" + repeat(")", depth) });
      expect(await $`echo ${nested(128)} ${inSubst(127)}`.text()).toBe("x x\n");
      expect(() => void $`echo ${nested(129)}`).toThrow(/depth ?exceeded/i);
      expect(() => void $`echo ${inSubst(128)}`).toThrow(/depth ?exceeded/i);
    });

    test("a form in a script with text that is not ASCII", async () => {
      await expectRows([
        ['S=é; echo ${S:-ü} ${U:-ü ö} "${U:-ü ö}" é${U:+ü}é${S:+ü}é ${#S}', "é ü ö ü ö ééüé 1\n"],
        ['for i in ${U:-ü ö} "${U:-ü  ö}" ${U:-"ü }"}é; do echo "[$i]"; done', "[ü]\n[ö]\n[ü  ö]\n[ü }é]\n"],
        ['X=日本語.txt; echo ${X%.*} ${X#日} ${X##*本} "${X%語*}" ${#X}', "日本語 本語.txt 語.txt 日本 7\n"],
        ['echo ${A:=é ü}; echo "[$A]"', "é ü\n[é ü]\n"],
        ["echo é ${U:?ünset é}; echo after", "", "bun: U: ünset é\n", 1],
        ["echo é ${X/é/ü}; echo after", "", "bun: ${X/é/ü}: bad substitution\n", 1],
        // The form is the end of the script.
        ["echo é ${X^^}", "", "bun: ${X^^}: bad substitution\n", 1],
        ["echo ${é}", "", "bun: ${é}: bad substitution\n", 1],
      ]);
      expect(() => void $`${{ raw: "echo é ${U:-ü" }}`).toThrow("Unclosed parameter expansion");
    });

    test("a form reads an environment set with .env()", async () => {
      const forms =
        '${FOO} ${FOO:-none} ${BAR:-none} ${FOO:+set} ${#FOO} ${FOO%r} "[${A:-d}] [${A-d}] [${A:+s}] [${A+s}]"';
      expect(await run("echo " + forms, { ...bunEnv, FOO: "bar", A: "" })).toEqual({
        stdout: "bar bar none set 3 ba [d] [] [] [s]\n",
        stderr: "",
        exitCode: 0,
      });
      // A shell variable is read before the environment.
      expect(await run("FOO=shell; echo ${FOO:-none} ${#FOO}", { ...bunEnv, FOO: "environment" })).toEqual({
        stdout: "shell 5\n",
        stderr: "",
        exitCode: 0,
      });
    });

    // `$` reads the raw template, so an escaped `${` is text.
    test("an escaped ${ in a template literal is text", async () => {
      const { stdout, stderr, exitCode } =
        await $`FOO=bar; echo \${FOO} \${FOO:-d} "\${NONE:?}" ${{ raw: "${FOO:-d} ${NONE:-d}" }}`.quiet();
      expect(stderr.toString()).toBe("");
      expect(stdout.toString()).toBe("${FOO} ${FOO:-d} ${NONE:?} bar d\n");
      expect(exitCode).toBe(0);
    });
  });

  describe("cd & pwd", () => {
    test("cd", async () => {
      const { stdout } = await $`cd ${temp_dir} && ls`;
      const str = stdout.toString();
      expect(
        str
          .split("\n")
          .filter(s => s.length > 0)
          .sort(),
      ).toEqual([...temp_files, "foo", "lmao.txt"].sort());
    });

    test("cd -", async () => {
      const { stdout } = await $`cd ${temp_dir} && pwd && cd - && pwd`;
      expect(stdout.toString()).toEqual(`${temp_dir}\n${process.cwd().replaceAll("\\", "/")}\n`);
    });

    test("cd with no args goes to $HOME", async () => {
      const { stdout, stderr, exitCode } = await $`pwd && cd && pwd`
        .env({ ...bunEnv, HOME: temp_dir, USERPROFILE: temp_dir })
        .quiet()
        .nothrow();
      expect(stderr.toString()).toBe("");
      expect(stdout.toString()).toBe(`${process.cwd().replaceAll("\\", "/")}\n${temp_dir}\n`);
      expect(exitCode).toBe(0);
    });

    test("cd with no args and HOME unset errors", async () => {
      const env: Record<string, string | undefined> = { ...bunEnv, HOME: "", USERPROFILE: "" };
      delete env.HOME;
      delete env.USERPROFILE;
      const { stderr, exitCode } = await $`cd`.env(env).quiet().nothrow();
      expect(stderr.toString()).toBe("cd: HOME not set\n");
      expect(exitCode).toBe(1);
    });

    // Overflowing the 4096-byte threadlocal join_buf used by changeCwdImpl would
    // corrupt adjacent TLS (ReleaseFast) or trip bounds checks (debug). These must
    // now return ENAMETOOLONG instead. Spawned in a subprocess so a regression
    // crashes the child, not the test runner.
    test("cd rejects path longer than buffer with ENAMETOOLONG", async () => {
      const script = `
        import { $ } from "bun";
        const big = "/" + Buffer.alloc(1 << 20, "a").toString();
        const { stderr, exitCode } = await $\`cd \${big}\`.nothrow().quiet();
        console.log(JSON.stringify({ exitCode, stderr: stderr.toString() }));
      `;
      await using proc = Bun.spawn({
        cmd: [bunExe(), "-e", script],
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      expect(stdout.trim()).toBe(JSON.stringify({ exitCode: 1, stderr: "cd: file name too long\n" }));
      expect(exitCode).toBe(0);
    });

    test("cd rejects relative path that would overflow join buffer", async () => {
      // cwd + "/" + rel must exceed join_buf.len (4096) even though rel alone might not;
      // the relative branch normalizes into the same buffer via joinZ with no bounds check.
      // Uses a 1MB relative path so a regression faults rather than silently corrupting TLS.
      const script = `
        import { $ } from "bun";
        const rel = Buffer.alloc(1 << 20, "a/").toString();
        const { stderr, exitCode } = await $\`cd \${rel}\`.nothrow().quiet();
        console.log(JSON.stringify({ exitCode, stderr: stderr.toString() }));
      `;
      await using proc = Bun.spawn({
        cmd: [bunExe(), "-e", script],
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      expect(stdout.trim()).toBe(JSON.stringify({ exitCode: 1, stderr: "cd: file name too long\n" }));
      expect(exitCode).toBe(0);
    });

    test(".cwd() rejects path longer than buffer with ENAMETOOLONG", async () => {
      const script = `
        import { $ } from "bun";
        const big = "/" + Buffer.alloc(1 << 20, "a").toString();
        try {
          await $\`echo hi\`.cwd(big);
          console.log("no-throw");
        } catch (e) {
          console.log(e.code ?? e.message);
        }
      `;
      await using proc = Bun.spawn({
        cmd: [bunExe(), "-e", script],
        env: bunEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      expect(stdout.trim()).toBe("ENAMETOOLONG");
      expect(exitCode).toBe(0);
    });

    test(".cwd() to a missing directory rejects the promise instead of throwing from then()", async () => {
      using dir = tempDir("cwd-missing", {});
      const missing = join(String(dir), "does-not-exist");
      const promise = $`echo hi`.cwd(missing).nothrow();
      // `then()` starts the shell. A setup failure must settle the promise,
      // not throw out of `then()`.
      const settled = promise.then(
        () => "resolved",
        e => e,
      );
      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("No such file or directory");
    });

    // handleChangeCwdErr's `else` arm previously returned `.failed` without writing
    // to stderr or calling done(), so any errno other than NOTDIR/NOENT/NAMETOOLONG
    // (e.g. EACCES, ELOOP) left the shell promise unresolved forever.
    test.if(isPosix && !isRoot)("cd with EACCES fails with exit code 1 instead of hanging", async () => {
      await using dir = tempDir("cd-eacces", { "placeholder.txt": "" });
      const noaccess = join(dir, "noaccess");
      mkdirSync(noaccess);
      chmodSync(noaccess, 0o000);
      try {
        const { stderr, exitCode } = await $`cd ${noaccess}`.quiet().nothrow();
        expect(stderr.toString()).toBe(`cd: Permission denied: ${noaccess}\n`);
        expect(exitCode).toBe(1);
      } finally {
        chmodSync(noaccess, 0o755);
      }
    });
  });

  test("which", async () => {
    const bogus = "akdfjlsdjflks";
    const { stdout } = await $`which ${BUN} ${bogus}`;
    const bunWhich = Bun.which(BUN);
    expect(stdout.toString()).toEqual(`${bunWhich}\n${bogus} not found\n`);
  });

  describe("rm", () => {
    let temp_dir: string;
    const files = {
      foo: "bar",
      bar: "baz",
      dir: {
        some: "more",
        files: "here",
      },
    };
    beforeAll(() => {
      temp_dir = tempDirWithFiles("temp-rm", files);
    });

    test("error without recursive option", async () => {
      const { stderr } = await $`rm -v ${temp_dir}`;
      expect(stderr.toString()).toEqual(`rm: ${temp_dir}: Is a directory\n`);
    });

    test("recursive", async () => {
      const { stdout } = await $`rm -vrf ${temp_dir}`;
      const str = stdout.toString();
      expect(
        str
          .split("\n")
          .filter(s => s.length !== 0)
          .sort(),
      ).toEqual(
        `${join(temp_dir, "foo")}
${join(temp_dir, "dir", "files")}
${join(temp_dir, "dir", "some")}
${join(temp_dir, "dir")}
${join(temp_dir, "bar")}
${temp_dir}`
          .split("\n")
          .sort(),
      );
    });
  });

  /**
   *
   */
  describe("escaping", () => {
    // Testing characters that need special handling when not quoted or in different contexts
    TestBuilder.command`echo ${"$"}`.stdout("$\n").runAsTest("dollar");
    TestBuilder.command`echo ${">"}`.stdout(">\n").runAsTest("right_arrow");
    TestBuilder.command`echo ${"&"}`.stdout("&\n").runAsTest("ampersand");
    TestBuilder.command`echo ${"|"}`.stdout("|\n").runAsTest("pipe");
    TestBuilder.command`echo ${"="}`.stdout("=\n").runAsTest("equals");
    TestBuilder.command`echo ${";"}`.stdout(";\n").runAsTest("semicolon");
    TestBuilder.command`echo ${"\n"}`.stdout("\n").runAsTest("newline");
    TestBuilder.command`echo ${"{"}`.stdout("{\n").runAsTest("left_brace");
    TestBuilder.command`echo ${"}"}`.stdout("}\n").runAsTest("right_brace");
    TestBuilder.command`echo ${","}`.stdout(",\n").runAsTest("comma");
    TestBuilder.command`echo ${"("}`.stdout("(\n").runAsTest("left_parenthesis");
    TestBuilder.command`echo ${")"}`.stdout(")\n").runAsTest("right_parenthesis");
    TestBuilder.command`echo ${"\\"}`.stdout("\\\n").runAsTest("backslash");
    TestBuilder.command`echo ${" "}`.stdout(" \n").runAsTest("space");
    TestBuilder.command`echo ${"'hello'"}`.stdout("'hello'\n").runAsTest("single_quote");
    TestBuilder.command`echo ${'"hello"'}`.stdout('"hello"\n').runAsTest("double_quote");
    TestBuilder.command`echo ${"`hello`"}`.stdout("`hello`\n").runAsTest("backtick");

    // Testing characters that need to be escaped within double quotes
    TestBuilder.command`echo "${"$"}"`.stdout("$\n").runAsTest("dollar_in_dquotes");
    TestBuilder.command`echo "${"`"}"`.stdout("`\n").runAsTest("backtick_in_dquotes");
    TestBuilder.command`echo "${'"'}"`.stdout('"\n').runAsTest("double_quote_in_dquotes");
    TestBuilder.command`echo "${"\\"}"`.stdout("\\\n").runAsTest("backslash_in_dquotes");

    // Testing characters that need to be escaped within single quotes
    TestBuilder.command`echo '${"$"}'`.stdout("$\n").runAsTest("dollar_in_squotes");
    TestBuilder.command`echo '${'"'}'`.stdout('"\n').runAsTest("double_quote_in_squotes");
    TestBuilder.command`echo '${"`"}'`.stdout("`\n").runAsTest("backtick_in_squotes");
    TestBuilder.command`echo '${"\\\\"}'`.stdout("\\\\\n").runAsTest("backslash_in_squotes");

    // Ensure that backslash escapes within single quotes are treated literally
    TestBuilder.command`echo '${"\\"}'`.stdout("\\\n").runAsTest("literal_backslash_single_quote");
    TestBuilder.command`echo '${"\\\\"}'`.stdout("\\\\\n").runAsTest("double_backslash_single_quote");

    // Edge cases with mixed quotes
    TestBuilder.command`echo "'\${"$"}'"`.stdout("'${$}'\n").runAsTest("mixed_quotes_dollar");
    TestBuilder.command`echo '"${"`"}"'`.stdout('"`"\n').runAsTest("mixed_quotes_backtick");

    // Compound command with special characters
    TestBuilder.command`echo ${"hello; echo world"}`.stdout("hello; echo world\n").runAsTest("compound_command");
    TestBuilder.command`echo ${"hello > world"}`.stdout("hello > world\n").runAsTest("redirect_in_echo");
    TestBuilder.command`echo ${"$(echo nested)"}`.stdout("$(echo nested)\n").runAsTest("nested_command_substitution");

    // Pathological cases involving multiple special characters
    TestBuilder.command`echo ${"complex > command; $(execute)"}`
      .stdout("complex > command; $(execute)\n")
      .runAsTest("complex_mixed_special_chars");
  });
});

describe("deno_task", () => {
  describe("commands", async () => {
    TestBuilder.command`echo 1`.stdout("1\n").runAsTest("echo 1");
    TestBuilder.command`echo 1 2   3`.stdout("1 2 3\n").runAsTest("echo 1 2   3");
    TestBuilder.command`echo "1 2   3"`.stdout("1 2   3\n").runAsTest('echo "1 2   3"');
    TestBuilder.command`echo 1 2\ \ \ 3`.stdout("1 2   3\n").runAsTest("echo 1 2\\ \\ \\ 3");
    TestBuilder.command`echo "1 2\ \ \ 3"`.stdout("1 2\\ \\ \\ 3\n").runAsTest('echo "1 2\\ \\ \\ 3"');
    TestBuilder.command`echo test$(echo 1    2)`.stdout("test1 2\n").runAsTest("echo test$(echo 1    2)");
    TestBuilder.command`echo test$(echo "1    2")`.stdout("test1 2\n").runAsTest('echo test$(echo "1    2")');
    TestBuilder.command`echo "test$(echo "1    2")"`.stdout("test1    2\n").runAsTest('echo "test$(echo "1    2")"');
    TestBuilder.command`echo test$(echo "1 2 3")`.stdout("test1 2 3\n").runAsTest('echo test$(echo "1 2 3")');
    TestBuilder.command`VAR=1 BUN_TEST_VAR=1 ${BUN} -e 'console.log(process.env.VAR)' && echo $VAR`
      .stdout("1\n\n")
      .runAsTest("shell var in command");
    TestBuilder.command`VAR=1 VAR2=2 BUN_TEST_VAR=1 ${BUN} -e 'console.log(process.env.VAR + process.env.VAR2)'`
      .stdout("12\n")
      .runAsTest("shell var in command 2");
    TestBuilder.command`EMPTY= BUN_TEST_VAR=1 ${BUN} -e ${"console.log(`EMPTY: ${process.env.EMPTY}`)"}`
      .stdout("EMPTY: \n")
      .runAsTest("empty shell var");
    TestBuilder.command`"echo" "1"`.stdout("1\n").runAsTest("echo 1 quoted");
    TestBuilder.command`echo test-dashes`.stdout("test-dashes\n").runAsTest("echo test-dashes");
    TestBuilder.command`echo 'a/b'/c`.stdout("a/b/c\n").runAsTest("echo 'a/b'/c");
    TestBuilder.command`echo 'a/b'ctest\"te  st\"'asdf'`
      .stdout('a/bctest"te st"asdf\n')
      .runAsTest("echoing a bunch of escapes and quotations");
    TestBuilder.command`echo --test=\"2\" --test='2' test\"TEST\" TEST'test'TEST 'test''test' test'test'\"test\" \"test\"\"test\"'test'`
      .stdout(`--test="2" --test=2 test"TEST" TESTtestTEST testtest testtest"test" "test""test"test\n`)
      .runAsTest("echoing a bunch of escapes and quotations 2");
  });

  describe("boolean logic", async () => {
    TestBuilder.command`echo 1 && echo 2 || echo 3`.stdout("1\n2\n").runAsTest("echo 1 && echo 2 || echo 3");
    TestBuilder.command`echo 1 || echo 2 && echo 3`.stdout("1\n3\n").runAsTest("echo 1 || echo 2 && echo 3");

    TestBuilder.command`echo 1 || (echo 2 && echo 3)`.stdout("1\n").runAsTest("or with subshell");
    TestBuilder.command`false || false || (echo 2 && false) || echo 3`.stdout("2\n3\n").runAsTest("or with subshell 2");
    TestBuilder.command`echo 1 || (echo 2 && echo 3)`.stdout("1\n").runAsTest("conditional with subshell");
    TestBuilder.command`false || false || (echo 2 && false) || echo 3`
      .stdout("2\n3\n")
      .runAsTest("conditional with subshell2");
  });

  describe("command substitution", async () => {
    TestBuilder.command`echo $(echo 1)`.stdout("1\n").runAsTest("nested echo cmd subst");
    TestBuilder.command`echo $(echo 1 && echo 2)`.stdout("1 2\n").runAsTest("nested echo cmd subst with conditional");
    // TODO Sleep tests

    describe("drops NUL bytes from the output", () => {
      TestBuilder.command`echo "$(echo -e 'a\0b\0c')" $(echo -e 'a\0b c\0d')`
        .stdout("abc ab cd\n")
        .runAsTest("passed to echo");

      TestBuilder.command`${BUN} run ./code.ts x $(echo -e '\0') y "$(echo -e '\0')" z`
        .ensureTempDir()
        .file("code.ts", `console.log(JSON.stringify(process.argv.slice(2)))`)
        .stdout(out => expect(JSON.parse(out)).toEqual(["x", "y", "", "z"]))
        .runAsTest("skips an unquoted NUL and passes a quoted NUL as an empty argument");

      TestBuilder.command`${BUN} exec ${`echo hi > "$(echo -e 'f\\0zz')"; touch t1zzz; [[ -f $(echo -e 't1\\0zzz') ]] && echo yes || echo no`}`
        .ensureTempDir()
        .stdout("yes\n")
        .fileEquals("fzz", "hi\n")
        .doesNotExist("f")
        .runAsTest("used as a redirect target or in a file test");
    });
  });

  describe("shell variables", async () => {
    TestBuilder.command`echo $VAR && VAR=1 && echo $VAR && ${BUN} -e ${"console.log(process.env.VAR)"}`
      .stdout("\n1\nundefined\n")
      .runAsTest("shell var");

    TestBuilder.command`VAR=1 && echo $VAR$VAR`.stdout("11\n").runAsTest("shell var 2");

    TestBuilder.command`VAR=1 && echo Test$VAR && echo $(echo "Test: $VAR") ; echo CommandSub$($VAR) ; echo $ ; echo \$VAR`
      .stdout("Test1\nTest: 1\nCommandSub\n$\n$VAR\n")
      .stderr("bun: command not found: 1\n")
      .runAsTest("shell var 3");

    // Assignment values are not field split (POSIX 2.9.1), so the command
    // substitution output keeps its interior whitespace.
    TestBuilder.command`VAR=$(echo a && echo b) && echo "$VAR"`
      .stdout("a\nb\n")
      .runAsTest("assignment keeps command substitution newlines");
  });

  describe("env variables", async () => {
    TestBuilder.command`echo $VAR && export VAR=1 && echo $VAR && BUN_TEST_VAR=1 ${BUN} -e 'console.log(process.env.VAR)'`
      .stdout("\n1\n1\n")
      .runAsTest("exported vars");

    TestBuilder.command`export VAR=1 VAR2=testing VAR3="test this out" && echo $VAR $VAR2 $VAR3`
      .stdout("1 testing test this out\n")
      .runAsTest("exported vars 2");

    const print = { raw: `${$.escape(BUN)} -p '[process.env.VAR, process.env.OTHER].join()'` };

    TestBuilder.command`VAR=1 && export VAR && ${print} && echo $VAR`
      .env(bunEnv)
      .stdout("1,\n1\n")
      .runAsTest("export of a variable that has a value");

    TestBuilder.command`export VAR=1 && export VAR && ${print} && echo $VAR`
      .env(bunEnv)
      .stdout("1,\n1\n")
      .runAsTest("export of an exported variable keeps its value");

    TestBuilder.command`export VAR=1; VAR=2; ${print}; echo $VAR; OTHER=3; ${print}`
      .env({ ...bunEnv, OTHER: "0" })
      .stdout("2,0\n2\n2,3\n")
      .runAsTest("an assignment to an exported variable is exported");

    TestBuilder.command`VAR=1; export VAR=2; echo $VAR; ${print}; VAR=3; echo $VAR; ${print}`
      .env(bunEnv)
      .stdout("2\n2,\n3\n3,\n")
      .runAsTest("export with a value replaces the variable's value");

    TestBuilder.command`export VAR; VAR=1; ${print}; (VAR=2; ${print}); ${print}`
      .env(bunEnv)
      .stdout("1,\n2,\n1,\n")
      .runAsTest("a variable that is exported before it has a value");

    test("cd sets PWD and OLDPWD after an assignment to them", async () => {
      using dir = tempDir("shell-cd-assigned", { "sub/.keep": "" });
      const { PWD, OLDPWD, ...env } = bunEnv as Record<string, string>;
      const { stdout, stderr, exitCode } =
        await $`PWD=x; OLDPWD=y; echo $PWD $OLDPWD; pwd; cd sub; pwd; echo $OLDPWD; echo $PWD`
          .cwd(String(dir))
          .env(env)
          .quiet()
          .nothrow();
      const [assigned, before, after, oldpwd, pwd] = stdout.toString().split(/\r?\n/);
      expect({ assigned, oldpwd, pwd, stderr: stderr.toString(), exitCode }).toEqual({
        assigned: "x y",
        oldpwd: before,
        pwd: after,
        stderr: "",
        exitCode: 0,
      });
      expect(after).not.toBe(before);
    });

    // `export` is a declaration utility: a `NAME=value` operand expands like
    // an assignment, with no field splitting of the substitution output.
    TestBuilder.command`export NAME=$(echo "hello world") && echo "NAME=[$NAME] world=[$world]"`
      .stdout("NAME=[hello world] world=[]\n")
      .runAsTest("export does not field split command substitution");

    TestBuilder.command`export A=$(echo one two) B=$(echo three four) && echo "$A,$B"`
      .stdout("one two,three four\n")
      .runAsTest("export does not field split multiple assignment operands");

    // A word that is not a literal `NAME=` assignment keeps the normal
    // field splitting, matching bash.
    TestBuilder.command`export $(echo "SPLIT=hello world") && echo "SPLIT=[$SPLIT]"`
      .stdout("SPLIT=[hello]\n")
      .runAsTest("export splits a non-assignment word");
  });

  describe("pipeline", async () => {
    TestBuilder.command`echo 1 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
      .stdout("1\n")
      .runAsTest("basic pipe");

    TestBuilder.command`echo 1 | echo 2 && echo 3`.stdout("2\n3\n").runAsTest("pipe in conditional");

    TestBuilder.command`echo $(${BUN} -e 'console.log(2)' && echo 3 & echo 1) | BUN_DEBUG_QUIET_LOGS=1 BUN_TEST_VAR=1 ${BUN} -e 'await process.stdin.pipe(process.stdout)'`
      .stdout("1 2 3\n")
      .runAsTest("complicated pipeline");

    TestBuilder.command`echo 2 | echo 1 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
      .stdout("1\n")
      .runAsTest("multi pipe");

    TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log(1); console.error(2);' | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
      .stdout("1\n")
      .stderr("2\n")
      .runAsTest("piping subprocesses");

    TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log(1); console.error(2);' |& BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
      // .stdout("1\n2\n")
      .error("Piping stdout and stderr (`|&`) is not supported yet. Please file an issue on GitHub.")
      .runAsTest("|&");

    // await TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log(1); console.error(2);' | BUN_TEST_VAR=1 ${BUN} -e 'setTimeout(async () => { await Deno.stdin.readable.pipeTo(Deno.stderr.writable) }, 10)' |& BUN_TEST_VAR=1 ${BUN} -e 'await Deno.stdin.readable.pipeTo(Deno.stderr.writable)'`
    //   .stderr("2\n1\n")
    //   .run();

    TestBuilder.command`echo 1 |& BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
      // .stdout("1\n")
      .error("Piping stdout and stderr (`|&`) is not supported yet. Please file an issue on GitHub.")
      .runAsTest("|& 2");

    TestBuilder.command`echo 1 | BUN_DEBUG_QUIET_LOGS=1 BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)' > output.txt`
      .fileEquals("output.txt", "1\n")
      .runAsTest("pipe with redirect to file");

    TestBuilder.command`echo 1 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stderr)' 2> output.txt`
      .fileEquals("output.txt", "1\n")
      .runAsTest("pipe with redirect stderr to file");

    if (isPosix) {
      TestBuilder.command`ls . | echo hi`.exitCode(0).stdout("hi\n").runAsTest("broken pipe builtin");
      TestBuilder.command`grep hi src/js_parser/parser.rs | echo hi`
        .exitCode(0)
        .stdout("hi\n")
        .stderr("")
        .runAsTest("broken pipe subproc");
    }

    TestBuilder.command`${BUN} -e 'process.exit(1)' | ${BUN} -e 'console.log("hi")'`
      .exitCode(0)
      .stdout("hi\n")
      .runAsTest("last exit code");

    TestBuilder.command`ls sldkfjlskdjflksdjflksjdf | ${BUN} -e 'console.log("hi")'`
      .exitCode(0)
      .stdout("hi\n")
      .stderr("ls: sldkfjlskdjflksdjflksjdf: No such file or directory\n")
      .runAsTest("last exit code");

    TestBuilder.command`ksldfjsdflsdfjskdfjlskdjflksdf | ${BUN} -e 'console.log("hi")'`
      .exitCode(0)
      .stdout("hi\n")
      .stderr("bun: command not found: ksldfjsdflsdfjskdfjlskdjflksdf\n")
      .runAsTest("last exit code 2");

    TestBuilder.command`echo hi | ${BUN} -e 'process.exit(69)'`.exitCode(69).stdout("").runAsTest("last exit code 3");

    describe("pipeline stack behavior", () => {
      // Test deep pipeline chains to stress the stack implementation
      TestBuilder.command`echo 1 | echo 2 | echo 3 | echo 4 | echo 5 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("5\n")
        .runAsTest("deep pipeline chain");

      // Test very deep chains that could overflow a recursion-based implementation
      TestBuilder.command`echo start | echo 1 | echo 2 | echo 3 | echo 4 | echo 5 | echo 6 | echo 7 | echo 8 | echo 9 | echo 10 | echo 11 | echo 12 | echo 13 | echo 14 | echo 15 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("15\n")
        .runAsTest("very deep pipeline chain");

      // Test nested pipelines in subshells
      TestBuilder.command`echo outer | (echo inner1 | echo inner2) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("inner2\n")
        .runAsTest("nested pipeline in subshell");

      // Test nested pipelines with command substitution
      TestBuilder.command`echo $(echo nested | echo pipe) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("pipe\n")
        .runAsTest("nested pipeline in command substitution");

      // Test multiple nested pipelines
      TestBuilder.command`(echo a | echo b) | (echo c | echo d) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("d\n")
        .runAsTest("multiple nested pipelines");

      // Test pipeline with conditional that contains another pipeline
      TestBuilder.command`echo test | (echo inner | echo nested && echo after) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("nested\nafter\n")
        .runAsTest("pipeline with conditional containing pipeline");

      // Test deeply nested subshells with pipelines
      TestBuilder.command`echo start | (echo l1 | (echo l2 | (echo l3 | echo final))) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("final\n")
        .runAsTest("deeply nested subshells with pipelines");

      // Test pipeline stack unwinding with early termination
      TestBuilder.command`echo 1 | echo 2 | echo 3 | false | echo 4 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("4\n")
        .runAsTest("pipeline with failing command");

      // Test interleaved pipelines and conditionals
      TestBuilder.command`echo a | echo b && echo c | echo d | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("b\nd\n")
        .runAsTest("interleaved pipelines and conditionals");

      // The job holds the pipe open, so the reader gets what it prints.
      TestBuilder.command`echo foreground | echo pipe && (echo background &) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("pipe\nbackground\n")
        .runAsTest("pipeline with background process");

      // Test rapid pipeline creation and destruction
      TestBuilder.command`echo 1 | echo 2; echo 3 | echo 4; echo 5 | echo 6 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("2\n4\n6\n")
        .runAsTest("rapid pipeline creation");

      // Test pipeline stack with error propagation
      TestBuilder.command`echo start | nonexistent_command | echo after || echo fallback`
        .stdout("after\n")
        .stderr("bun: command not found: nonexistent_command\n")
        .runAsTest("pipeline error propagation");

      // Test nested pipeline with mixed success/failure
      TestBuilder.command`(echo success | echo works) | (nonexistent | echo backup) || echo final_fallback`
        .stdout("backup\n")
        .stderr(s => s.includes("command not found"))
        .runAsTest("nested pipeline mixed success failure");

      TestBuilder.command`echo 0 | echo 1 | echo 2 | echo 3 | echo 4 | echo 5 | echo 6 | echo 7 | echo 8 | echo 9 | echo 10 | echo 11 | echo 12 | echo 13 | echo 14 | echo 15 | echo 16 | echo 17 | echo 18 | echo 19 | echo 20 | echo 21 | echo 22 | echo 23 | echo 24 | echo 25 | echo 26 | echo 27 | echo 28 | echo 29 | echo 30 | echo 31 | echo 32 | echo 33 | echo 34 | echo 35 | echo 36 | echo 37 | echo 38 | echo 39 | echo 40 | echo 41 | echo 42 | echo 43 | echo 44 | echo 45 | echo 46 | echo 47 | echo 48 | echo 49 | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("49\n")
        .runAsTest("long pipeline builtin");

      TestBuilder.command`echo 0 | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | cat | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("0\n")
        .runAsTest("long pipeline");

      // Test pipeline stack consistency with complex nesting
      TestBuilder.command`echo outer | (echo inner1 | echo inner2 | (echo deep1 | echo deep2) | echo inner3) | echo final | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("final\n")
        .runAsTest("complex nested pipeline consistency");

      // Test pipeline interruption and resumption
      TestBuilder.command`echo start | (echo pause; echo resume) | echo end | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("end\n")
        .runAsTest("pipeline interruption resumption");

      // Test extremely deep nested pipeline - this would cause stack overflow with recursion
      TestBuilder.command`echo level0 | (echo level1 | (echo level2 | (echo level3 | (echo level4 | (echo level5 | (echo level6 | (echo level7 | (echo level8 | (echo level9 | (echo level10 | (echo level11 | (echo level12 | (echo level13 | (echo level14 | (echo level15 | (echo level16 | (echo level17 | (echo level18 | (echo level19 | echo deep_final))))))))))))))))))) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("deep_final\n")
        .runAsTest("extremely deep nested pipeline");

      // Test pathological case: deep nesting + long chains
      TestBuilder.command`echo start | (echo n1 | echo n2 | echo n3 | (echo deep1 | echo deep2 | echo deep3 | (echo deeper1 | echo deeper2 | echo deeper3 | (echo deepest1 | echo deepest2 | echo deepest_final)))) | BUN_TEST_VAR=1 ${BUN} -e 'process.stdin.pipe(process.stdout)'`
        .stdout("deepest_final\n")
        .runAsTest("pathological deep nesting with long chains");
    });
  });

  describe("redirects", async function igodf() {
    TestBuilder.command`echo 5 6 7 > test.txt`.fileEquals("test.txt", "5 6 7\n").runAsTest("basic redirect");

    TestBuilder.command`echo 1 2 3 && echo 1 > test.txt`
      .stdout("1 2 3\n")
      .fileEquals("test.txt", "1\n")
      .runAsTest("basic redirect with &&");

    // subdir
    TestBuilder.command`mkdir subdir && cd subdir && echo 1 2 3 > test.txt`
      .fileEquals(`subdir/test.txt`, "1 2 3\n")
      .runAsTest("redirect to file");

    // absolute path
    TestBuilder.command`echo 1 2 3 > "$PWD/test.txt"`
      .fileEquals("test.txt", "1 2 3\n")
      .runAsTest("redirection path gets expanded");

    // stdout
    TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log(1); console.error(5)' 1> test.txt`
      .stderr("5\n")
      .fileEquals("test.txt", "1\n")
      .runAsTest("redirect stdout of subproccess");

    // stderr
    TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log(1); console.error(5)' 2> test.txt`
      .stdout("1\n")
      .fileEquals("test.txt", "5\n")
      .runAsTest("redirect stderr of subprocess");

    // invalid fd
    // await TestBuilder.command`echo 2 3> test.txt`
    //   .ensureTempDir()
    //   .stderr("only redirecting to stdout (1) and stderr (2) is supported\n")
    //   .exitCode(1)
    //   .run();

    // /dev/null
    TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log(1); console.error(5)' 2> /dev/null`
      .stdout("1\n")
      .runAsTest("/dev/null");

    // appending
    TestBuilder.command`echo 1 > test.txt && echo 2 >> test.txt`
      .fileEquals("test.txt", "1\n2\n")
      .runAsTest("appending");

    // &> and &>> redirect
    await TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log(1); setTimeout(() => console.error(23), 10)' &> file.txt && BUN_TEST_VAR=1 ${BUN} -e 'console.log(456); setTimeout(() => console.error(789), 10)' &>> file.txt`
      .fileEquals("file.txt", "1\n23\n456\n789\n")
      .runAsTest("&> and &>> redirect");

    // multiple arguments after re-direct
    // await TestBuilder.command`export TwoArgs=testing\\ this && echo 1 > $TwoArgs`
    //   .stderr(
    //     'redirect path must be 1 argument, but found 2 (testing this). Did you mean to quote it (ex. "testing this")?\n',
    //   )
    //   .exitCode(1)
    //   .run();

    // zero arguments after re-direct
    TestBuilder.command`echo 1 > $EMPTY`
      .stderr("bun: ambiguous redirect: at `echo`\n")
      .exitCode(1)
      .runAsTest("zero arguments after re-direct");

    describe("multiple arguments after re-direct (ambiguous)", () => {
      // bash: `*.txt: ambiguous redirect`, exit 1, tree unchanged.
      // Previously bun concatenated the matched names into one bogus path.
      TestBuilder.command`echo hi > *.txt; ls`
        .ensureTempDir()
        .file("a1.txt", "A\n")
        .file("b2.txt", "B\n")
        .stderr("bun: ambiguous redirect: at `echo`\n")
        .stdout(out => expect(sortedShellOutput(out)).toEqual(["a1.txt", "b2.txt"]))
        .fileEquals("a1.txt", "A\n")
        .fileEquals("b2.txt", "B\n")
        .runAsTest("> glob matching multiple files");

      TestBuilder.command`echo hi >> *.txt; ls`
        .ensureTempDir()
        .file("a1.txt", "A\n")
        .file("b2.txt", "B\n")
        .stderr("bun: ambiguous redirect: at `echo`\n")
        .stdout(out => expect(sortedShellOutput(out)).toEqual(["a1.txt", "b2.txt"]))
        .fileEquals("a1.txt", "A\n")
        .fileEquals("b2.txt", "B\n")
        .runAsTest(">> glob matching multiple files");

      TestBuilder.command`cat < *.txt`
        .ensureTempDir()
        .file("a1.txt", "A\n")
        .file("b2.txt", "B\n")
        .stderr(s => {
          expect(s).toContain("ambiguous redirect");
          expect(s).not.toContain("a1.txt");
          expect(s).not.toContain("b2.txt");
        })
        .exitCode(1)
        .runAsTest("< glob matching multiple files");

      TestBuilder.command`echo hi > {a,b}.txt; ls`
        .ensureTempDir()
        .stderr("bun: ambiguous redirect: at `echo`\n")
        .stdout("")
        .runAsTest("> brace expansion producing multiple words");

      TestBuilder.command`BUN_TEST_VAR=1 ${BUN} -e 'console.log("hi")' > *.txt; ls`
        .ensureTempDir()
        .file("a1.txt", "A\n")
        .file("b2.txt", "B\n")
        .stderr(s => expect(s).toContain("ambiguous redirect"))
        .stdout(out => expect(sortedShellOutput(out)).toEqual(["a1.txt", "b2.txt"]))
        .fileEquals("a1.txt", "A\n")
        .fileEquals("b2.txt", "B\n")
        .runAsTest("> glob matching multiple files (subprocess)");

      // Control: a glob that matches exactly one file redirects to it.
      TestBuilder.command`echo hi > a1*`
        .ensureTempDir()
        .file("a1.txt", "A\n")
        .file("b2.txt", "B\n")
        .exitCode(0)
        .fileEquals("a1.txt", "hi\n")
        .fileEquals("b2.txt", "B\n")
        .runAsTest("> glob matching a single file writes to it");
    });

    TestBuilder.command`echo foo bar > file.txt; cat < file.txt`
      .ensureTempDir()
      .stdout("foo bar\n")
      .runAsTest("redirect input");

    TestBuilder.command`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log('Stdout'); console.error('Stderr')"} 2>&1`
      .stdout("Stdout\nStderr\n")
      .runAsTest("redirect stderr to stdout");

    TestBuilder.command`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log('Stdout'); console.error('Stderr')"} 1>&2`
      .stderr("Stdout\nStderr\n")
      .runAsTest("redirect stdout to stderr");

    TestBuilder.command`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log('Stdout'); console.error('Stderr')"} 2>&1`
      .stdout("Stdout\nStderr\n")
      .quiet()
      .runAsTest("redirect stderr to stdout quiet");

    TestBuilder.command`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log('Stdout'); console.error('Stderr')"} 1>&2`
      .stderr("Stdout\nStderr\n")
      .quiet()
      .runAsTest("redirect stdout to stderr quiet");

    TestBuilder.command`echo hi > /dev/null`.quiet().runAsTest("redirect /dev/null");

    TestBuilder.command`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log('Hello friends')"} > /dev/null`
      .quiet()
      .runAsTest("subproc redirect /dev/null");

    const code = /* ts */ `
      import { $ } from 'bun'

      await $\`echo Bunception!\`
      `;

    TestBuilder.command`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${code} > /dev/null`
      .quiet()
      .runAsTest("bunception redirect /dev/null");
  });

  describe("pwd", async () => {
    TestBuilder.command`pwd && cd sub_dir && pwd && cd ../ && pwd`
      .directory("sub_dir")
      .file("file.txt", "test")
      // $TEMP_DIR gets replaced with the actual temp dir by the test runner
      .stdout(`$TEMP_DIR\n${join("$TEMP_DIR", "sub_dir")}\n$TEMP_DIR\n`)
      .runAsTest("pwd");
  });

  test("change env", async () => {
    {
      const { stdout } = await $`echo $FOO`.env({ ...bunEnv, FOO: "bar" });
      expect(stdout.toString()).toEqual("bar\n");
    }

    {
      const { stdout } = await $`BUN_TEST_VAR=1 ${BUN} -e 'console.log(JSON.stringify(process.env))'`.env({
        ...bunEnv,
        FOO: "bar",
      });
      expect(JSON.parse(stdout.toString())).toEqual({
        ...bunEnv,
        BUN_TEST_VAR: "1",
        FOO: "bar",
      });
    }

    {
      const { stdout } = await $`BUN_TEST_VAR=1 ${BUN} -e 'console.log(JSON.stringify(process.env))'`.env({
        ...bunEnv,
        FOO: "bar",
      });
      expect(JSON.parse(stdout.toString())).toEqual({
        ...bunEnv,
        BUN_TEST_VAR: "1",
        FOO: "bar",
      });
    }
  });

  // https://github.com/oven-sh/bun/issues/11305
  test.todoIf(isWindows)("stacktrace", async () => {
    // const folder = TestBuilder.tmpdir();
    const code = /* ts */ `import { $ } from 'bun'

    $.throws(true)

    async function someFunction() {
      await $\`somecommandthatdoesnotexist\`
    }

    await someFunction()
    `;

    const [_, lineNr] = code
      .split("\n")
      .map((l, i) => [l, i + 1] as const)
      .find(([line, _]) => line.includes("somecommandthatdoesnotexist"))!;

    if (lineNr === undefined) throw new Error("uh oh");

    await TestBuilder.command`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${code} 2>&1`
      .exitCode(1)
      .stdout(s => expect(s).toInclude(`[eval]:${lineNr}`))
      .run();
  });

  test("big_data", async () => {
    const writerCode = /* ts */ `

    const writer = Bun.stdout.writer();
    const buf = new Uint8Array(128 * 1024).fill('a'.charCodeAt(0))
    for (let i = 0; i < 10; i++) {
      writer.write(buf);
      await writer.flush();
    }
    `;

    const tmpdir = TestBuilder.tmpdir();
    // I think writing 1mb of 'a's to the terminal breaks CI so redirect to a FD instead
    const { stdout, stderr, exitCode } = await $`${BUN} -e ${writerCode} > ${tmpdir}/output.txt`.env(bunEnv);

    expect(stderr.length).toEqual(0);
    expect(stdout.length).toEqual(0);
    expect(exitCode).toEqual(0);

    const s = await stat(`${tmpdir}/output.txt`);
    expect(s.size).toEqual(10 * 128 * 1024);
  });

  // https://github.com/oven-sh/bun/issues/9458
  test("input", async () => {
    const inputCode = /* ts */ `
    const downArrow = '\\x1b[B';
    const enterKey = '\\x0D';
    await Bun.sleep(100)
    const writer = Bun.stdout.writer();
    writer.write(downArrow)
    await Bun.sleep(100)
    writer.write(enterKey)
    writer.flush()
    `;

    const code = /* ts */ `
    import { expect } from 'bun:test'
    const expected = [
      '\\x1b[B',
      '\\x0D'
    ].join("")
    let i = 0
    let buf = ""
    const writer = Bun.stdout.writer();
    process.stdin.on("data", async chunk => {
      const input = chunk.toString();
      buf += input;
      if (buf === expected) {
        writer.write(buf);
        await writer.flush();
      }
    });
    `;

    const { stdout, stderr, exitCode } =
      await Bun.$`BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${inputCode} | BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${code}`;

    expect(exitCode).toBe(0);
    expect(stderr.length).toBe(0);
    expect(stdout.toString()).toEqual("\x1b[B\x0D");
  });
});

describe("if_clause", () => {
  TestBuilder.command /* sh */ `
# The name of the package we're interested in
package_name=react

filename=package.json

if [[ -f $filename ]]; then
  echo The file $filename exists and is a regular file.
  echo Checking for $package_name in dependencies...

  # Attempt to extract the package version from dependencies
  dep_version=$(jq -r ".dependencies[\"$package_name\"]" $filename)

  # If not found in dependencies, try devDependencies
  if [[ -z $dep_version ]] || [[ $dep_version == null ]]; then
    dep_version=$(jq -r ".devDependencies[\"$package_name\"]" $filename)
  fi

  # Check if we got a non-empty, non-null version string
  if [[ -n $dep_version ]] && [[ $dep_version != null ]]; then
    echo The package $package_name is listed as a dependency with version: $dep_version.
  else
    echo The package $package_name is not listed as a dependency.
  fi
else
  echo The file $filename does not exist or is not a regular file.
fi
`
    .file(
      "package.json",
      `{
  "private": true,
  "name": "bun",
  "dependencies": {
    "@vscode/debugadapter": "1.61.0",
    "esbuild": "0.17.15",
    "eslint": "8.20.0",
    "eslint-config-prettier": "8.5.0",
    "mitata": "0.1.3",
    "peechy": "0.4.34",
    "prettier": "3.2.5",
    "react": "next",
    "react-dom": "next",
    "source-map-js": "1.0.2",
    "typescript": "5.0.2"
  },
  "devDependencies": {
  },
  "scripts": {
  }
}
`,
    )
    .stdout(
      "The file package.json exists and is a regular file.\nChecking for react in dependencies...\nThe package react is listed as a dependency with version: next.\n",
    );

  TestBuilder.command`
  if
    echo cond;
  then
    echo then;
  elif
    echo elif;
  then
    echo elif then;
  else
    echo else;
  fi`
    .stdout("cond\nthen\n")
    .runAsTest("basic");

  TestBuilder.command`
  if
    echo cond
  then
    echo then
  elif
    echo elif
  then
    echo elif then
  else
    echo else
  fi`
    .stdout("cond\nthen\n")
    .runAsTest("basic without semicolon");

  TestBuilder.command`
  if
    lkfjslkdjfsldf
  then
    echo shouldnt see this
  else
    echo okay here
  fi`
    .stdout("okay here\n")
    .stderr("bun: command not found: lkfjslkdjfsldf\n")
    .runAsTest("else basic");

  TestBuilder.command`
  if
    lkfjslkdjfsldf
  then
    echo shouldnt see this
  elif
    sdfkjsldf
  then
    echo shouldnt see this either
  else
    echo okay here
  fi`
    .stdout("okay here\n")
    .stderr("bun: command not found: lkfjslkdjfsldf\nbun: command not found: sdfkjsldf\n")
    .runAsTest("else");

  TestBuilder.command`
  if
    echo hi
  then
    echo hey
  else
    echo uh oh
  fi | cat
  `
    .stdout("hi\nhey\n")
    .runAsTest("in pipeline");

  TestBuilder.command`if echo hi; then echo lmao; fi && echo nice`
    .stdout("hi\nlmao\nnice\n")
    .runAsTest("no else, cond true");

  TestBuilder.command`if BUNISBAD; then echo not true; fi && echo bun is good`
    .stdout("bun is good\n")
    .stderr("bun: command not found: BUNISBAD\n")
    .runAsTest("no else, cond false");

  TestBuilder.command`if [[ -f package.json ]]
  then
    a
    b
  else
    c
  fi`
    .exitCode(1)
    .file("package.json", "lol")
    .stderr("bun: command not found: a\nbun: command not found: b\n")
    .runAsTest("multi statement then");

  TestBuilder.command`if
    [[ -f package.json ]]
    [[ -f lkdfjlskdf ]]
  then
    echo yeah...
    echo nope!
  else
    echo okay
    echo makes sense!
  fi`
    .file("package.json", "lol")
    .stdout("okay\nmakes sense!\n")
    .runAsTest("multi statement in all branches");

  ["if", "else", "elif", "then", "fi"].map(tok => {
    TestBuilder.command`"${{ raw: tok }}"`
      .stderr(`bun: command not found: ${tok}\n`)
      .exitCode(1)
      .runAsTest(`quoted ${tok} doesn't break`);

    TestBuilder.command`echo ${{ raw: "lksdfjklsdjf" + tok }}`
      .stdout(`lksdfjklsdjf${tok}\n`)
      .runAsTest(`${tok} in script does not break parsing 1`);

    TestBuilder.command`echo ${{ raw: "hi " + tok }}`
      .stdout(`hi ${tok}\n`)
      .runAsTest(`${tok} in script does not break parsing 2`);

    TestBuilder.command`echo ${{ raw: tok + " hi" }}`
      .stdout(`${tok} hi\n`)
      .runAsTest(`${tok} in script does not break parsing 3`);
  });

  TestBuilder.command`echo fif hi`.stdout("fif hi\n").runAsTest("parsing edge case");

  // Ported from https://github.com/posix-shell-tests/posix-shell-tests/
  describe("ported from posix shell tests", () => {
    // test_oE 'execution path of if, true'
    TestBuilder.command`if echo foo; then echo bar; fi`.stdout("foo\nbar\n").runAsTest("execution path of if, true");

    // test_oE 'execution path of if, false'
    TestBuilder.command`if ! echo foo; then echo bar; fi`
      .stdout("foo\n")
      .todo("! not supported")
      .runAsTest("execution path of if, false");

    // test_oE 'execution path of if-else, true'
    TestBuilder.command`if echo foo; then echo bar; else echo baz; fi`
      .stdout("foo\nbar\n")
      .runAsTest("execution path of if-else, true");

    // test_oE 'execution path of if-else, false'
    TestBuilder.command`if ! echo foo; then echo bar; else echo baz; fi`
      .stdout("foo\nbaz\n")
      .todo("! not supported")
      .runAsTest("execution path of if-else, false");

    // test_oE 'execution path of if-elif, true'
    TestBuilder.command`if echo 1; then echo 2; elif echo 3; then echo 4; fi`
      .stdout("1\n2\n")
      .runAsTest("execution path of if-elif, true");

    // test_oE 'execution path of if-elif, false-true'
    TestBuilder.command`if ! echo 1; then echo 2; elif echo 3; then echo 4; fi`
      .stdout("1\n3\n4\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif, false-true");

    // test_oE 'execution path of if-elif, false-false'
    TestBuilder.command`if ! echo 1; then echo 2; elif ! echo 3; then echo 4; fi`
      .stdout("1\n3\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif, false-false");

    // test_oE 'execution path of if-elif-else, true'
    TestBuilder.command`if echo 1; then echo 2; elif echo 3; then echo 4; else echo 5; fi`
      .stdout("1\n2\n")
      .runAsTest("execution path of if-elif-else, true");

    // test_oE 'execution path of if-elif-else, false-true'
    TestBuilder.command`if ! echo 1; then echo 2; elif echo 3; then echo 4; else echo 5; fi`
      .stdout("1\n3\n4\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-else, false-true");

    // test_oE 'execution path of if-elif-else, false-false'
    TestBuilder.command`if ! echo 1; then echo 2; elif ! echo 3; then echo 4; else echo 5; fi`
      .stdout("1\n3\n5\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-else, false-false");

    // test_oE 'execution path of if-elif-elif, true'
    TestBuilder.command`if echo 1; then echo 2; elif echo 3; then echo 4; elif echo 5; then echo 6; fi`
      .stdout("1\n2\n")
      .runAsTest("execution path of if-elif-elif, true");

    // test_oE 'execution path of if-elif-elif, false-true'
    TestBuilder.command`if ! echo 1; then echo 2; elif echo 3; then echo 4; elif echo 5; then echo 6; fi`
      .stdout("1\n3\n4\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-elif, false-true");

    // test_oE 'execution path of if-elif-elif, false-false-true'
    TestBuilder.command`if ! echo 1; then echo 2; elif ! echo 3; then echo 4; elif echo 5; then echo 6; fi`
      .stdout("1\n3\n5\n6\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-elif, false-false-true");

    // test_oE 'execution path of if-elif-elif, false-false-false'
    TestBuilder.command`if ! echo 1; then echo 2; elif ! echo 3; then echo 4; elif ! echo 5; then echo 6; fi`
      .stdout("1\n3\n5\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-elif, false-false-false");

    // test_oE 'execution path of if-elif-elif-else, true'
    TestBuilder.command`if echo 1; then echo 2; elif echo 3; then echo 4; elif echo 5; then echo 6; else echo 7; fi`
      .stdout("1\n2\n")
      .runAsTest("execution path of if-elif-elif-else, true");

    // test_oE 'execution path of if-elif-elif-else, false-true'
    TestBuilder.command`if ! echo 1; then echo 2; elif echo 3; then echo 4; elif echo 5; then echo 6; else echo 7; fi`
      .stdout("1\n3\n4\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-elif-else, false-true");

    // test_oE 'execution path of if-elif-elif-else, false-false-true'
    TestBuilder.command`if ! echo 1; then echo 2; elif ! echo 3; then echo 4; elif echo 5; then echo 6; else echo 7; fi`
      .stdout("1\n3\n5\n6\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-elif-else, false-false-true");

    // test_oE 'execution path of if-elif-elif-else, false-false-false'
    TestBuilder.command`if ! echo 1; then echo 2; elif ! echo 3; then echo 4; elif ! echo 5; then echo 6; else echo 7; fi`
      .stdout("1\n3\n5\n7\n")
      .todo("! not supported")
      .runAsTest("execution path of if-elif-elif-else, false-false-false");

    const exit = (code: number): { raw: string } => ({
      raw:
        process.platform !== "win32"
          ? `bash -c 'exit $1' -- ${code}`
          : `BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e 'process.exit(${code})'`,
    });

    // test_x -e 0 'exit status of if, true-true'
    TestBuilder.command`if ${exit(0)}; then ${exit(0)}; fi`.exitCode(0).runAsTest("exit status of if, true-true");
    // test_x -e 1 'exit status of if, true-false'
    TestBuilder.command`if ${exit(0)}; then ${exit(1)}; fi`.exitCode(1).runAsTest("exit status of if, true-false");

    // test_x -e 0 'exit status of if, false'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; fi`.exitCode(0).runAsTest("exit status of if, false");

    // test_x -e 0 'exit status of if-else, true-true'
    TestBuilder.command`if ${exit(0)}; then ${exit(0)}; else ${exit(1)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-else, true-true");

    // test_x -e 1 'exit status of if-else, true-false'
    TestBuilder.command`if ${exit(0)}; then ${exit(1)}; else ${exit(2)}; fi`
      .exitCode(1)
      .runAsTest("exit status of if-else, true-false");

    // test_x -e 0 'exit status of if-else, false-true'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; else ${exit(0)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-else, false-true");

    // test_x -e 2 'exit status of if-else, false-false'
    TestBuilder.command`if ${exit(1)}; then ${exit(0)}; else ${exit(2)}; fi`
      .exitCode(2)
      .runAsTest("exit status of if-else, false-false");

    // test_x -e 0 'exit status of if-elif, true-true'
    TestBuilder.command`if ${exit(0)}; then ${exit(0)}; elif ${exit(1)}; then ${exit(2)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-elif, true-true");

    // test_x -e 1 'exit status of if-elif, true-false'
    TestBuilder.command`if ${exit(0)}; then ${exit(1)}; elif ${exit(2)}; then ${exit(3)}; fi`
      .exitCode(1)
      .runAsTest("exit status of if-elif, true-false");

    // test_x -e 0 'exit status of if-elif, false-true-true'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(0)}; then ${exit(0)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-elif, false-true-true");

    // test_x -e 3 'exit status of if-elif, false-true-false'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(0)}; then ${exit(3)}; fi`
      .exitCode(3)
      .runAsTest("exit status of if-elif, false-true-false");

    // test_x -e 0 'exit status of if-elif-elif-else, true-true'
    TestBuilder.command`if ${exit(0)}; then ${exit(0)}; elif ${exit(1)}; then ${exit(2)}; elif ${exit(3)}; then ${exit(4)}; else ${exit(5)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-elif-elif-else, true-true");

    // test_x -e 11 'exit status of if-elif-elif-else, true-false'
    TestBuilder.command`if ${exit(0)}; then ${exit(11)}; elif ${exit(1)}; then ${exit(2)}; elif ${exit(3)}; then ${exit(4)}; else ${exit(5)}; fi`
      .exitCode(11)
      .runAsTest("exit status of if-elif-elif-else, true-false");

    // test_x -e 0 'exit status of if-elif-elif-else, false-true-true'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(0)}; then ${exit(0)}; elif ${exit(3)}; then ${exit(4)}; else ${exit(5)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-elif-elif-else, false-true-true");

    // test_x -e 13 'exit status of if-elif-elif-else, false-true-false'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(0)}; then ${exit(13)}; elif ${exit(3)}; then ${exit(4)}; else ${exit(5)}; fi`
      .exitCode(13)
      .runAsTest("exit status of if-elif-elif-else, false-true-false");

    // test_x -e 0 'exit status of if-elif-elif-else, false-false-true-true'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(3)}; then ${exit(4)}; elif ${exit(0)}; then ${exit(0)}; else ${exit(5)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-elif-elif-else, false-false-true-true");

    // test_x -e 5 'exit status of if-elif-elif-else, false-false-true-false'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(3)}; then ${exit(4)}; elif ${exit(0)}; then ${exit(5)}; else ${exit(6)}; fi`
      .exitCode(5)
      .runAsTest("exit status of if-elif-elif-else, false-false-true-false");

    // test_x -e 0 'exit status of if-elif-elif-else, false-false-false-true'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(3)}; then ${exit(4)}; elif ${exit(5)}; then ${exit(6)}; else ${exit(0)}; fi`
      .exitCode(0)
      .runAsTest("exit status of if-elif-elif-else, false-false-false-true");

    // test_x -e 7 'exit status of if-elif-elif-else, false-false-false-false'
    TestBuilder.command`if ${exit(1)}; then ${exit(2)}; elif ${exit(3)}; then ${exit(4)}; elif ${exit(5)}; then ${exit(6)}; else ${exit(7)}; fi`
      .exitCode(7)
      .runAsTest("exit status of if-elif-elif-else, false-false-false-false");

    // test_oE 'linebreak after if'
    TestBuilder.command`if
echo foo;then echo bar;fi`
      .stdout("foo\nbar\n")
      .runAsTest("linebreak after if");

    // test_oE 'linebreak before then (after if)'
    TestBuilder.command`if echo foo
then echo bar;fi`
      .stdout("foo\nbar\n")
      .runAsTest("linebreak before then (after if)");

    // test_oE 'linebreak after then (after if)'
    TestBuilder.command`if echo foo;then
echo bar;fi`
      .stdout("foo\nbar\n")
      .runAsTest("linebreak after then (after if)");

    // test_oE 'linebreak before fi (after then)'
    TestBuilder.command`if echo foo;then echo bar
fi`
      .stdout("foo\nbar\n")
      .runAsTest("linebreak before fi (after then)");

    // test_oE 'linebreak before elif'
    TestBuilder.command`if ! echo foo;then echo bar
elif echo baz;then echo qux;fi`
      .stdout("foo\nbaz\nqux\n")
      .todo("! not supported")
      .runAsTest("linebreak before elif");

    // test_oE 'linebreak after elif'
    TestBuilder.command`if ! echo foo;then echo bar;elif
echo baz;then echo qux;fi`
      .stdout("foo\nbaz\nqux\n")
      .todo("! not supported")
      .runAsTest("linebreak after elif");

    // test_oE 'linebreak before then (after elif)'
    TestBuilder.command`if ! echo foo;then echo bar;elif echo baz
then echo qux;fi`
      .stdout("foo\nbaz\nqux\n")
      .todo("! not supported")
      .runAsTest("linebreak before then (after elif)");

    // test_oE 'linebreak after then (after elif)'
    TestBuilder.command`if ! echo foo;then echo bar;elif echo baz;then
echo qux;fi`
      .stdout("foo\nbaz\nqux\n")
      .todo("! not supported")
      .runAsTest("linebreak after then (after elif)");

    // test_oE 'linebreak before else'
    TestBuilder.command`if ! echo foo;then echo bar
else echo baz;fi`
      .stdout("foo\nbaz\n")
      .todo("! not supported")
      .runAsTest("linebreak before else");

    // test_oE 'linebreak after else'
    TestBuilder.command`if ! echo foo;then echo bar;else
echo baz;fi`
      .stdout("foo\nbaz\n")
      .todo("! not supported")
      .runAsTest("linebreak after else");

    // test_oE 'linebreak before fi (after else)'
    TestBuilder.command`if ! echo foo;then echo bar;else echo baz
fi`
      .stdout("foo\nbaz\n")
      .todo("! not supported")
      .runAsTest("linebreak before fi (after else)");

    // test_oE 'command ending with asynchronous command (after if)'
    TestBuilder.command`if echo foo&then wait;fi`
      .stdout("foo\n")
      .runAsTest("command ending with asynchronous command (after if)");

    // test_oE 'command ending with asynchronous command (after then)'
    TestBuilder.command`if echo foo;then echo bar&fi;wait`
      .stdout("foo\nbar\n")
      .runAsTest("command ending with asynchronous command (after then)");

    // test_oE 'command ending with asynchronous command (after elif)'
    TestBuilder.command`if ! echo foo;then echo bar;elif echo baz&then wait;fi`
      .stdout("foo\nbaz\n")
      .todo("! not supported")
      .runAsTest("command ending with asynchronous command (after elif)");

    // test_oE 'command ending with asynchronous command (after else)'
    TestBuilder.command`if ! echo foo;then echo bar;elif ! echo baz;then echo qux;else echo quux;fi;wait`
      .stdout("foo\nbaz\nquux\n")
      .todo("! not supported")
      .runAsTest("command ending with asynchronous command (after else)");

    // test_oE 'more than one inner command'
    TestBuilder.command`if echo 1; echo 2
echo 3; ! echo 4; then echo x1; echo x2
echo x3; echo x4; elif echo 5; echo 6
echo 7; echo 8; then echo 9; echo 10
echo 11; echo 12; else echo x5; echo x6
echo x7; echo x8; fi`
      .stdout("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n")
      .todo("! not supported")
      .runAsTest("more than one inner command");

    // test_oE 'nest between if and then'
    TestBuilder.command`if { echo foo; } then echo bar; fi`
      .stdout("foo\nbar\n")
      .todo("grouping with { and } not supported yet")
      .runAsTest("nest between if and then");

    // test_oE 'nest between then and fi'
    TestBuilder.command`if echo foo; then { echo bar; } fi`
      .stdout("foo\nbar\n")
      .todo("grouping with { and } not supported yet")
      .runAsTest("nest between then and fi");

    // test_oE 'nest between then and elif'
    TestBuilder.command`if echo foo; then { echo bar; } elif echo baz; then echo qux; fi`
      .stdout("foo\nbar\n")
      .todo("grouping with { and } not supported yet")
      .runAsTest("nest between then and elif");

    // test_oE 'nest between elif and then'
    TestBuilder.command`if echo foo; then echo bar; elif { echo baz; } then echo qux; fi`
      .stdout("foo\nbar\n")
      .todo("grouping with { and } not supported yet")
      .runAsTest("nest between elif and then");

    // test_oE 'nest between then and else'
    TestBuilder.command`if ! echo foo; then { echo bar; } else echo baz; fi`
      .stdout("foo\nbaz\n")
      .todo("! not supported")
      .runAsTest("nest between then and else");

    // test_oE 'nest between then and else'
    TestBuilder.command`if ! echo foo; then echo bar; else { echo baz; } fi`
      .stdout("foo\nbaz\n")
      .todo("! not supported")
      .runAsTest("nest between then and else");

    // test_oE 'redirection on if'
    TestBuilder.command`if echo foo
then echo bar
else echo baz
fi >redir_out
cat redir_out`
      .stdout("foo\nbar\n")
      .todo("redirecting if-else not supported yet")
      .runAsTest("redirection on if");
  });
});

describe("for_loop", () => {
  TestBuilder.command`for i in 1 2 3; do echo $i; done`.stdout("1\n2\n3\n").runAsTest("basic");

  TestBuilder.command`
for name in alice bob
do
  echo hello $name
  echo bye $name
done
echo end`
    .stdout("hello alice\nbye alice\nhello bob\nbye bob\nend\n")
    .runAsTest("newlines instead of semicolons");

  TestBuilder.command`for f in *.txt; do echo "<$f>"; done`
    .file("a.txt", "a")
    .file("b c.txt", "b c")
    .file("d.md", "d")
    .stdout(out => expect(sortedShellOutput(out)).toEqual(["<a.txt>", "<b c.txt>"]))
    .runAsTest("glob, one iteration per file even with spaces in the name");

  TestBuilder.command`for f in *.nope; do echo $f; done; echo after`
    .stdout("after\n")
    .stderr("bun: no matches found: *.nope\n")
    .runAsTest("a glob that matches nothing fails the loop, not the script");

  TestBuilder.command`for x in {a,b}{1,2}; do echo $x; done`.stdout("a1\na2\nb1\nb2\n").runAsTest("brace expansion");

  TestBuilder.command`LIST="x y z"; for x in $(echo 1 2) "$(echo 3 4)" $LIST; do echo "<$x>"; done`
    .stdout("<1>\n<2>\n<3 4>\n<x y z>\n")
    .runAsTest("command substitution is split into fields unless quoted, variables are not");

  TestBuilder.command`for x in ${"a b"} ${["c d", "e"]} ${"*"}; do echo "<$x>"; done`
    .file("file.txt", "")
    .stdout("<a b>\n<c d>\n<e>\n<*>\n")
    .runAsTest("interpolated values are one word each and never syntax");

  TestBuilder.command`for x in $UNSET; do echo never; done; for y in; do echo never; done; echo "<$x$y>"`
    .stdout("<>\n")
    .runAsTest("an empty list runs nothing and leaves the variable unset");

  TestBuilder.command`for x in "" ''; do echo "<$x>"; done`.stdout("<>\n<>\n").runAsTest("quoted empty words count");

  TestBuilder.command`x=before; for x in 1 2; do echo $x; done; echo after=$x`
    .stdout("1\n2\nafter=2\n")
    .runAsTest("the variable keeps its last value");

  TestBuilder.command`for x in a; do ${BUN} -e "console.log(process.env.x, process.env.y)"; done`
    .env({ ...bunEnv, y: "exported" })
    .stdout("undefined exported\n")
    .runAsTest("the variable is a shell variable, not an environment variable");

  TestBuilder.command`for i in 1 2; do for j in a b; do echo $i$j; done; done`
    .stdout("1a\n1b\n2a\n2b\n")
    .runAsTest("nested");

  TestBuilder.command`for i in 1 2 3; do echo $i; done | cat`
    .stdout("1\n2\n3\n")
    .runAsTest("as the first member of a pipeline");

  TestBuilder.command`echo in | for i in 1; do cat; done`.stdout("in\n").runAsTest("the body reads the loop's stdin");

  TestBuilder.command`x=outer; for x in inner; do echo $x; done | cat; echo $x`
    .stdout("inner\nouter\n")
    .runAsTest("a loop in a pipeline runs in a subshell");

  TestBuilder.command`echo $(for i in 1 2; do echo $i; done); (for i in 3 4; do echo $i; done)`
    .stdout("1 2\n3\n4\n")
    .runAsTest("in a command substitution and in a subshell");

  TestBuilder.command`for i in 1 2; do echo $i; done && echo and; for i in 1; do false; done || echo or`
    .stdout("1\n2\nand\nor\n")
    .runAsTest("with && and ||");

  TestBuilder.command`if for i in 1 2; do [[ $i == 1 ]]; done; then echo yes; else echo no; fi`
    .stdout("no\n")
    .runAsTest("exits with the status of the last command the body ran");

  TestBuilder.command`false; for i in; do echo never; done`
    .exitCode(0)
    .runAsTest("exits with 0 when the body never ran");

  TestBuilder.command`for i in $(seq 1 5000); do echo $i; done`
    .stdout(out => expect(out).toBe(Array.from({ length: 5000 }, (_, i) => `${i + 1}\n`).join("")))
    .runAsTest("many iterations");

  TestBuilder.command`for i in for in do done if then fi; do echo $i do done; done`
    .stdout("for do done\nin do done\ndo do done\ndone do done\nif do done\nthen do done\nfi do done\n")
    .runAsTest("reserved words are ordinary words in the list and in arguments");

  TestBuilder.command`for f in a b; do cd $f; pwd; cd ..; done`
    .directory("a")
    .directory("b")
    .stdout(out =>
      expect(
        out
          .trim()
          .split("\n")
          .map(dir => dir.split(/[\\/]/).at(-1)),
      ).toEqual(["a", "b"]),
    )
    .runAsTest("cd in the body moves the shell");

  test("in a script file", async () => {
    using dir = tempDir("shell-for-loop", {
      "a.txt": "",
      "b.txt": "",
      "loops.sh": `
for f in *.txt
do
  echo file $f
done
for i in 1 2 3; do
  for j in a b; do
    if [[ $j == b ]]; then continue 2; fi
    if [[ $i == 3 ]]; then break 2; fi
    echo $i$j
  done
done
for i in $(seq 1 300); do n=$i; done
echo counted to $n
for f in *.nope; do echo never; done
for f in last; do false; done
`,
    });
    await using proc = Bun.spawn({
      cmd: [BUN, "loops.sh"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(stderr).toBe("bun: no matches found: *.nope\n");
    expect(stdout.split("\n").sort()).toEqual(["", "1a", "2a", "counted to 300", "file a.txt", "file b.txt"]);
    expect(exitCode).toBe(1);
  }, 30_000);

  test("a loop of builtins gives the event loop a turn", async () => {
    let turns = 0;
    let running = true;
    const turn = () => {
      if (!running) return;
      turns++;
      setImmediate(turn);
    };
    setImmediate(turn);
    const { stdout } = await $`for i in $(seq 1 2000); do n=$i; done; echo $n`.quiet();
    running = false;
    expect(stdout.toString()).toBe("2000\n");
    expect(turns).toBeGreaterThanOrEqual(5);
  });

  test("nested loops of builtins give the event loop a turn", async () => {
    let turns = 0;
    let running = true;
    const turn = () => {
      if (!running) return;
      turns++;
      setImmediate(turn);
    };
    setImmediate(turn);
    // No loop here has as many rounds as one loop runs between two turns.
    const words = Array.from({ length: 40 }, (_, i) => String(i));
    const { stdout } = await $`for i in ${words}; do for j in ${words}; do n=$i-$j; done; done; echo $n`.quiet();
    running = false;
    expect(stdout.toString()).toBe("39-39\n");
    expect(turns).toBeGreaterThanOrEqual(5);
  });

  test("a loop is not held back by the rounds another loop of its pipeline counts", async () => {
    // The first loop counts exactly as many rounds as a loop runs between two turns, then waits
    // for a write to a pipe. The count is full every time the second loop comes back from its turn.
    const script =
      "for a in $(seq 1 40); do for j in $(seq 1 127); do true; done; echo a$a 1>&2; done | for i in 1 2 3; do echo pass$i 1>&2; done";
    await using proc = Bun.spawn({
      cmd: [BUN, "exec", script],
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
    const lines = stderr.trim().split("\n");
    expect(lines).toHaveLength(43);
    expect(lines.indexOf("pass3")).toBeGreaterThan(-1);
    expect(lines.indexOf("pass3")).toBeLessThan(lines.indexOf("a40"));
    expect(exitCode).toBe(0);
  });

  // ShellPromise.kill() is not in every build these tests run against.
  test.skipIf(typeof ($`true` as any).kill !== "function")("kill() stops a loop of builtins", async () => {
    const script = $`for i in $(seq 1 20000); do true; done; echo finished`.quiet().nothrow() as any;
    const running = script.run();
    running.kill();
    const result = await running;
    expect(result.stdout.toString()).toBe("");
    expect(result.exitCode).toBe(143);
  });

  describe("break and continue", () => {
    TestBuilder.command`for i in 1 2 3; do if [[ $i == 2 ]]; then break; fi; echo $i; done; echo end`
      .stdout("1\nend\n")
      .runAsTest("break");

    TestBuilder.command`for i in 1 2 3; do if [[ $i == 2 ]]; then continue; fi; echo $i; done; echo end`
      .stdout("1\n3\nend\n")
      .runAsTest("continue");

    TestBuilder.command`for i in 1 2 3; do echo $i; [[ $i == 2 ]] && break; echo after $i; done`
      .stdout("1\nafter 1\n2\n")
      .runAsTest("break after &&");

    TestBuilder.command`for i in 1 2; do break || echo or; echo never; done; for i in 1 2; do continue && echo and; echo never; done`
      .stdout("")
      .runAsTest("nothing else in the list runs");

    TestBuilder.command`for i in 1 2; do for j in a b; do echo $i$j; break; done; echo outer $i; done`
      .stdout("1a\nouter 1\n2a\nouter 2\n")
      .runAsTest("break leaves the innermost loop");

    TestBuilder.command`for i in 1 2; do for j in a b; do echo $i$j; break 2; done; echo never; done; echo end`
      .stdout("1a\nend\n")
      .runAsTest("break 2");

    TestBuilder.command`for i in 1 2; do for j in a b; do echo $i$j; continue 2; done; echo never; done; echo end`
      .stdout("1a\n2a\nend\n")
      .runAsTest("continue 2");

    TestBuilder.command`for i in 1 2; do for j in a b; do for k in x y; do echo $i$j$k; if [[ $j == a ]]; then continue 2; fi; break 3; done; done; done; echo end`
      .stdout("1ax\n1bx\nend\n")
      .runAsTest("three deep");

    TestBuilder.command`for i in 1 2; do for j in a b; do echo $i$j; break 99; done; done; echo end`
      .stdout("1a\nend\n")
      .runAsTest("a count past the outermost loop ends them all");

    TestBuilder.command`for i in 1 2; do false; break; done`
      .exitCode(0)
      .runAsTest("break is the last command of the loop");

    TestBuilder.command`if for i in 1 2; do false; continue; done; then echo yes; fi`
      .stdout("yes\n")
      .runAsTest("so is continue");

    TestBuilder.command`break; continue 2; echo end`
      .stdout("end\n")
      .stderr("break: only meaningful in a loop\ncontinue: only meaningful in a loop\n")
      .runAsTest("outside a loop they warn and do nothing");

    TestBuilder.command`for i in 1 2; do (break; echo subshell $i); done`
      .stdout("subshell 1\nsubshell 2\n")
      .stderr("break: only meaningful in a loop\nbreak: only meaningful in a loop\n")
      .runAsTest("a subshell is outside the loop");

    TestBuilder.command`for i in 1 2; do x=$(echo a; break; echo never); echo "[$x]"; echo "[$(continue; echo never)]"; done`
      .stdout("[a]\n[]\n[a]\n[]\n")
      .runAsTest("in a command substitution they end the substitution, not the loop");

    TestBuilder.command`for i in 1 2; do echo $(for j in a b; do echo $i$j; break 2; done; echo never); done`
      .stdout("1a\n2a\n")
      .runAsTest("a count cannot reach out of a command substitution");

    TestBuilder.command`for i in 1 2; do break | cat; echo $i; done`
      .stdout("1\n2\n")
      .runAsTest("break in a pipeline member does not reach the loop");

    TestBuilder.command`for i in 1 2; do (break; echo subshell $i) | cat; if true; then continue; echo if $i; fi | cat; done`
      .stdout("subshell 1\nif 1\nsubshell 2\nif 2\n")
      .stderr(
        "break: only meaningful in a loop\ncontinue: only meaningful in a loop\n" +
          "break: only meaningful in a loop\ncontinue: only meaningful in a loop\n",
      )
      .runAsTest("a compound command that is a pipeline member is outside the loop");

    TestBuilder.command`for i in 1 2; do for j in a b; do echo $i$j; break 2; done | cat; echo after $i; done`
      .stdout("1a\nafter 1\n2a\nafter 2\n")
      .runAsTest("a count stops at a loop that is a pipeline member");

    TestBuilder.command`for i in 1 2; do for j in a b; do echo $i$j; break 0; echo never; done; echo never; done; echo end`
      .stdout("1a\nend\n")
      .stderr("break: 0: loop count out of range\n")
      .runAsTest("a count of 0 is an error that ends every loop");

    TestBuilder.command`for i in 1 2; do echo $i; continue nope; echo never; done; echo end`
      .stdout("1\nend\n")
      .stderr("continue: nope: numeric argument required\n")
      .runAsTest("so is a count that is not a number");

    TestBuilder.command`for i in 1 2; do echo $i; break 1 2; echo never; done; echo end`
      .stdout("1\nend\n")
      .stderr("break: too many arguments\n")
      .runAsTest("and more than one count");

    TestBuilder.command`if for i in 1; do break 0; done; then echo yes; else echo no; fi`
      .stdout("no\n")
      .stderr("break: 0: loop count out of range\n")
      .runAsTest("a bad count fails");
  });
});

describe("while_loop", () => {
  TestBuilder.command`n=; while [[ $n != xxx ]]; do n=x$n; echo $n; done`.stdout("x\nxx\nxxx\n").runAsTest("while");

  TestBuilder.command`n=; until [[ $n == xxx ]]; do n=x$n; echo $n; done`.stdout("x\nxx\nxxx\n").runAsTest("until");

  TestBuilder.command`
n=
while [[ $n != xx ]]
do
  n=x$n
  echo round $n
done
until [[ $n == xxxx ]]
do
  n=x$n
  echo round $n
done
echo end`
    .stdout("round x\nround xx\nround xxx\nround xxxx\nend\n")
    .runAsTest("newlines instead of semicolons");

  TestBuilder.command`while false; do echo never; done; until true; do echo never; done; echo end`
    .stdout("end\n")
    .runAsTest("the body does not run when the first condition says stop");

  TestBuilder.command`until [[ -f ready ]]; do echo waiting; touch ready; done; echo ready`
    .ensureTempDir()
    .stdout("waiting\nready\n")
    .runAsTest("until a file exists");

  TestBuilder.command`until ${BUN} -e "process.exit(0)"; do echo never; done; echo end`
    .stdout("end\n")
    .runAsTest("the exit code of a program is the condition");

  TestBuilder.command`n=; while n=x$n; echo cond $n; [[ $n != xxx ]]; do echo body $n; done`
    .stdout("cond x\nbody x\ncond xx\nbody xx\ncond xxx\n")
    .runAsTest("the condition is a list and its last command decides");

  TestBuilder.command`while false;; do echo never; break; done; n=; until [[ $n == x ]]; ; do n=x; echo $n; done`
    .stdout("x\n")
    .runAsTest("a statement without a command does not decide");

  TestBuilder.command`for i in 1 2; do n=; while [[ $n != xx ]]; do n=x$n; echo $i$n; done; done`
    .stdout("1x\n1xx\n2x\n2xx\n")
    .runAsTest("nested in a for loop");

  TestBuilder.command`a=; until [[ $a == xx ]]; do a=x$a; b=; while [[ $b != yy ]]; do b=y$b; echo $a$b; done; done`
    .stdout("xy\nxyy\nxxy\nxxyy\n")
    .runAsTest("while nested in until");

  TestBuilder.command`n=; while [[ $n != xx ]]; do n=x$n; echo $n; done | cat`
    .stdout("x\nxx\n")
    .runAsTest("as the first member of a pipeline");

  TestBuilder.command`echo in | while true; do cat; break; done`
    .stdout("in\n")
    .runAsTest("the body reads the loop's stdin");

  TestBuilder.command`n=outer; while true; do n=inner; echo $n; break; done | cat; echo $n`
    .stdout("inner\nouter\n")
    .runAsTest("a loop in a pipeline runs in a subshell");

  TestBuilder.command`echo $(n=; while [[ $n != xx ]]; do n=x$n; echo $n; done); (until false; do echo sub; break; done)`
    .stdout("x xx\nsub\n")
    .runAsTest("in a command substitution and in a subshell");

  TestBuilder.command`while false; do true; done && echo and; n=; until [[ $n == x ]]; do n=x; false; done || echo or`
    .stdout("and\nor\n")
    .runAsTest("with && and ||");

  TestBuilder.command`n=; if while [[ $n != xx ]]; do n=x$n; [[ $n == x ]]; done; then echo yes; else echo no; fi`
    .stdout("no\n")
    .runAsTest("exits with the status of the last command the body ran");

  TestBuilder.command`false; while false; do echo never; done`
    .exitCode(0)
    .runAsTest("exits with 0 when the body never ran");

  TestBuilder.command`while echo while until do done; false; do echo never; done; until echo ${"done"}; do echo never; done`
    .stdout("while until do done\ndone\n")
    .runAsTest("reserved words are ordinary words in arguments");

  TestBuilder.command`n=; while [[ $n != xxx ]]; do n=x$n; cd $n; pwd; done`
    .directory("x/xx/xxx")
    .stdout(out =>
      expect(
        out
          .trim()
          .split("\n")
          .map(dir => dir.split(/[\\/]/).at(-1)),
      ).toEqual(["x", "xx", "xxx"]),
    )
    .runAsTest("cd in the body moves the shell");

  test("in a script file", async () => {
    using dir = tempDir("shell-while-loop", {
      "loops.sh": `
n=
while [[ $n != xxx ]]
do
  n=x$n
  if [[ $n == xx ]]; then continue; fi
  echo while $n
done
until [[ -f stop ]]; do
  echo until
  touch stop
done
while true; do
  for i in 1 2; do
    echo for $i
    break 2
  done
done
until false; do false; break; done
`,
    });
    await using proc = Bun.spawn({
      cmd: [BUN, "loops.sh"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(stderr).toBe("");
    expect(stdout).toBe("while x\nwhile xxx\nuntil\nfor 1\n");
    expect(exitCode).toBe(0);
  });

  // `bun script.sh` has an event loop of its own, which only polls when no task is queued. The
  // left loop never waits for anything, and ends once the right side has seen its program exit.
  test.skipIf(isWindows)("a loop of builtins lets the rest of a script file run", async () => {
    using dir = tempDir("shell-while-script-poll", {
      "poll.sh": `until cd marker 2> /dev/null; do true; done | (bun -e "0"; mkdir marker)\necho end\n`,
    });
    await using proc = Bun.spawn({
      cmd: [BUN, "poll.sh"],
      env: bunEnv,
      cwd: String(dir),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(stderr).toBe("");
    expect(stdout).toBe("end\n");
    expect(exitCode).toBe(0);
  });

  test("a loop of builtins gives the event loop a turn", async () => {
    let turns = 0;
    let running = true;
    const turn = () => {
      if (!running) return;
      turns++;
      setImmediate(turn);
    };
    setImmediate(turn);
    const target = Buffer.alloc(2000, "x").toString();
    const { stdout } = await $`n=; while [[ $n != ${target} ]]; do n=x$n; done; echo finished`.quiet();
    running = false;
    expect(stdout.toString()).toBe("finished\n");
    expect(turns).toBeGreaterThanOrEqual(5);
  });

  test("a loop can wait for something the same process does", async () => {
    using dir = tempDir("shell-while-poll", {});
    setImmediate(() => mkdirSync(join(String(dir), "ready")));
    const { stdout, stderr, exitCode } = await $`until [[ -d ready ]]; do true; done; echo found`
      .cwd(String(dir))
      .quiet()
      .nothrow();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("found\n");
    expect(exitCode).toBe(0);
  });

  // The loop is in a subshell so that the test can see where it stopped: it has 1000 rounds
  // in it and its reader leaves after the first line.
  TestBuilder.command`(n=; while [[ $n != ${Buffer.alloc(1000, "x").toString()} ]]; do n=x$n; echo y; done; echo $n 1>&2) | head -n 1`
    .stdout("y\n")
    .stderr(rounds => expect(rounds.trim().length).toBeWithin(1, 1000))
    .runAsTest("ends when nothing reads its output any more");

  // ShellPromise.kill() is not in every build these tests run against.
  test.skipIf(typeof ($`true` as any).kill !== "function")("kill() stops a loop of builtins", async () => {
    const target = Buffer.alloc(3000, "x").toString();
    const script = $`n=; while [[ $n != ${target} ]]; do n=x$n; done; echo finished`.quiet().nothrow() as any;
    const running = script.run();
    running.kill();
    const result = await running;
    expect(result.stdout.toString()).toBe("");
    expect(result.exitCode).toBe(143);
  });

  describe("break and continue", () => {
    TestBuilder.command`while true; do echo once; break; echo never; done; echo end`
      .stdout("once\nend\n")
      .runAsTest("break leaves an endless loop");

    TestBuilder.command`n=; while [[ $n != xxxx ]]; do n=x$n; [[ $n == xx ]] && continue; echo $n; done`
      .stdout("x\nxxx\nxxxx\n")
      .runAsTest("continue runs the condition again");

    TestBuilder.command`for i in 1 2; do while true; do echo $i; break 2; done; echo never; done; echo end`
      .stdout("1\nend\n")
      .runAsTest("break 2 leaves the for loop around it");

    TestBuilder.command`for i in 1 2; do while true; do echo $i; continue 2; done; echo never; done; echo end`
      .stdout("1\n2\nend\n")
      .runAsTest("continue 2 goes on with the for loop around it");

    TestBuilder.command`n=; until [[ $n == xx ]]; do n=x$n; for i in a b; do echo $n$i; continue 2; done; echo never; done; echo end`
      .stdout("xa\nxxa\nend\n")
      .runAsTest("continue 2 from a for loop runs the condition again");

    TestBuilder.command`while true; do until false; do while true; do echo deep; break 3; done; done; done; echo end`
      .stdout("deep\nend\n")
      .runAsTest("three deep");

    TestBuilder.command`while true; do false; break; done`
      .exitCode(0)
      .runAsTest("break is the last command of the loop");

    TestBuilder.command`while break; do echo never; done; until break; do echo never; done; echo end`
      .stdout("end\n")
      .runAsTest("break in the condition ends the loop");

    TestBuilder.command`n=; while n=x$n; [[ $n == x ]] && continue; [[ $n != xxx ]]; do echo $n; done; echo end`
      .stdout("xx\nend\n")
      .runAsTest("continue in the condition starts the next round");

    TestBuilder.command`until continue; do echo never; done; echo end`
      .stdout("end\n")
      .runAsTest("a condition that ends the loop uses up the continue");

    TestBuilder.command`for i in 1 2; do while continue 2; do echo never; done; echo never; done; echo end`
      .stdout("end\n")
      .runAsTest("continue 2 in the condition goes on with the loop around it");

    TestBuilder.command`for i in 1 2; do until continue 2; do echo never; done; echo never; done; echo end`
      .stdout("end\n")
      .runAsTest("also when the condition ends the loop");

    TestBuilder.command`for i in 1 2; do until break 2; do echo never; done; echo never; done; echo end`
      .stdout("end\n")
      .runAsTest("break 2 in the condition leaves the loop around it");

    TestBuilder.command`n=; while [[ $n != xx ]] || break; do n=x$n; false; done`
      .exitCode(0)
      .runAsTest("a loop that break ends in the condition exits with 0");

    TestBuilder.command`if while break 0; do true; done; then echo yes; else echo no; fi`
      .stdout("yes\n")
      .stderr("break: 0: loop count out of range\n")
      .runAsTest("a bad count in a condition that ends the loop is not the status of the loop");

    TestBuilder.command`if until break 0; do true; done; then echo yes; else echo no; fi`
      .stdout("no\n")
      .stderr("break: 0: loop count out of range\n")
      .runAsTest("in a condition that goes on it is");

    TestBuilder.command`while true; do break; done; break; until false; do break; done; continue; echo end`
      .stdout("end\n")
      .stderr("break: only meaningful in a loop\ncontinue: only meaningful in a loop\n")
      .runAsTest("after the loop they are outside a loop again");

    TestBuilder.command`for i in 1 2; do n=; while [[ $n != xx ]]; do n=x$n; echo $i$n; continue 2; echo never; done | cat; done; echo end`
      .stdout("1x\n1xx\n2x\n2xx\nend\n")
      .runAsTest("a count stops at a loop that is a pipeline member");

    TestBuilder.command`while true; do (break; echo subshell); break; done`
      .stdout("subshell\n")
      .stderr("break: only meaningful in a loop\n")
      .runAsTest("a subshell is outside the loop");

    TestBuilder.command`while true; do echo "[$(break; echo never)]"; break; done`
      .stdout("[]\n")
      .runAsTest("in a command substitution they end the substitution, not the loop");

    TestBuilder.command`n=; while [[ $n != xx ]]; do n=x$n; break | cat; echo $n; done`
      .stdout("x\nxx\n")
      .runAsTest("break in a pipeline member does not reach the loop");
  });
});

describe("arithmetic", () => {
  // Each row is an expression and what bash 5.2 prints for `echo $((expression))`: the value, or the message
  // after `bash: line 1: `. The rows of a table run as one script. Where a test says so, Bun Shell leaves bash
  // on purpose: data (the value of a variable, what `$name`, `$(command)` or `${value}` adds) is a number in an
  // expression, and never an operator, an assignment or the name of a variable.
  type Rows = [expression: string, printed: string][];

  async function evaluate(rows: Rows) {
    const script = rows.map(([expression]) => `echo $((${expression}))`).join("\n");
    const { stdout, stderr, exitCode } = await $`${{ raw: script }}`.quiet();
    return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
  }

  function itIs(name: string, rows: Rows) {
    test(name, async () => {
      expect(await evaluate(rows)).toEqual({
        stdout: rows.map(([, value]) => value + "\n").join(""),
        stderr: "",
        exitCode: 0,
      });
    });
  }

  function itFails(name: string, rows: Rows) {
    test(name, async () => {
      expect(await evaluate(rows)).toEqual({
        stdout: "",
        stderr: rows.map(([, message]) => `bun: ${message}\n`).join(""),
        exitCode: 1,
      });
    });
  }

  itIs("operators and their precedence", [
    ["1 + 2", "3"],
    ["7 - 10", "-3"],
    ["6 * 7", "42"],
    ["7 / 2", "3"],
    ["-7 / 2", "-3"],
    ["7 % 3", "1"],
    ["-7 % 2", "-1"],
    ["2 ** 10", "1024"],
    ["2**3**2", "512"],
    ["-2**2", "4"],
    ["3 ** 0", "1"],
    ["0 ** 0", "1"],
    ["1 + 2 * 3", "7"],
    ["(1 + 2) * 3", "9"],
    ["2 * (3 + (4 - 1))", "12"],
    ["1 << 4", "16"],
    ["-16 >> 2", "-4"],
    ["5 & 3", "1"],
    ["5 | 3", "7"],
    ["5 ^ 3", "6"],
    ["~5", "-6"],
    ["!5", "0"],
    ["!0", "1"],
    ["!!5", "1"],
    ["~~5", "5"],
    ["-!0", "-1"],
    ["- -1", "1"],
    ["+-+-1", "1"],
    ["1 - - 1", "2"],
    ["1 ++ 1", "2"],
    ["1 -- 1", "2"],
    ["++5", "5"],
    ["--5", "5"],
    ["1 < 2", "1"],
    ["2 < 2", "0"],
    ["2 <= 1", "0"],
    ["2 <= 2", "1"],
    ["3 >= 3", "1"],
    ["3 > 3", "0"],
    ["1 == 1", "1"],
    ["1 != 1", "0"],
    ["1 && 0", "0"],
    ["1 && 2", "1"],
    ["0 || 0", "0"],
    ["0 || 3", "1"],
    ["1 ? 2 : 3", "2"],
    ["0 ? 2 : 3", "3"],
    ["1 ? 2 : 3 ? 4 : 5", "2"],
    ["0 ? 2 : 0 ? 4 : 5", "5"],
    ["1 ? 2, 3 : 4", "3"],
    ["1, 2, 3", "3"],
    ["1 + 2 << 3", "24"],
    ["1 << 2 < 5", "1"],
    ["1 < 2 == 1", "1"],
    ["3 == 3 & 1", "1"],
    ["1 & 3 ^ 2", "3"],
    ["1 ^ 3 | 4", "6"],
    ["1 | 3 ^ 3", "1"],
    ["0 | 1 && 0", "0"],
    ["2 | 1 && 1", "1"],
    ["1 || 0 && 0", "1"],
    ["0 || 0 ? 1 : 2", "2"],
    ["2 + 3 * 4 ** 2 / 8 % 5", "3"],
    ["-3 ** 2 + !0 * ~0", "8"],
    ["10 - 2 - 3", "5"],
    ["100 / 5 / 2", "10"],
    ["2 ** 2 ** 3", "256"],
    ["1 - -1 - - -1", "1"],
  ]);

  itIs("numbers in base 8, 16 and base#digits", [
    ["0", "0"],
    ["010", "8"],
    ["0x1F", "31"],
    ["0X1f", "31"],
    ["0x", "0"],
    ["2#101", "5"],
    ["16#ff", "255"],
    ["36#z", "35"],
    ["36#Z", "35"],
    ["62#Z", "61"],
    ["64#@_", "4031"],
    ["37#1", "1"],
    ["3#2", "2"],
  ]);

  itIs("64-bit integers that wrap", [
    ["9223372036854775807", "9223372036854775807"],
    ["9223372036854775807 + 1", "-9223372036854775808"],
    ["9223372036854775808", "-9223372036854775808"],
    ["-9223372036854775808 / -1", "-9223372036854775808"],
    ["-9223372036854775808 % -1", "0"],
    ["2 ** 62 * 2", "-9223372036854775808"],
    ["2 ** 64", "0"],
    ["1<<64", "1"],
    ["1<<-1", "-9223372036854775808"],
  ]);

  itIs("an operand that is not evaluated cannot divide by zero", [
    ["0 && 1/0", "0"],
    ["1 || 1/0", "1"],
    ["1 ? 2 : 1/0", "2"],
    ["0 ? 1/0 : 3", "3"],
    ["0 && (1 || 1/0)", "0"],
    ["1 || 0 && 1/0", "1"],
    ["0 ? 1 % 0 : 1 ? 5 : 1/0", "5"],
  ]);

  itFails("errors", [
    ["1/0", '1/0: division by 0 (error token is "0")'],
    ["1 % 0", '1 % 0: division by 0 (error token is "0")'],
    [" 1/0 ", '1/0 : division by 0 (error token is "0 ")'],
    ["3 / (1 - 1) * 2", '3 / (1 - 1) * 2: division by 0 (error token is "(1 - 1) * 2")'],
    ["6 /\n0", '6 /\n0: division by 0 (error token is "\n0")'],
    ["a %= 0", 'a %= 0: division by 0 (error token is "0")'],
    ["a /= 0", 'a /= 0: division by 0 (error token is "0")'],
    ["a = 1/0", 'a = 1/0: division by 0 (error token is "0")'],
    ["2**-1", '2**-1: exponent less than 0 (error token is "1")'],
    ["0 && 2**-1", '0 && 2**-1: exponent less than 0 (error token is "1")'],
    ["1 +", '1 +: syntax error: operand expected (error token is "+")'],
    ["1 + (2 * ) ", '1 + (2 * ) : syntax error: operand expected (error token is ") ")'],
    ["a=", 'a=: syntax error: operand expected (error token is "=")'],
    ["()", '(): syntax error: operand expected (error token is ")")'],
    ["!", '!: syntax error: operand expected (error token is "!")'],
    ["~", '~: syntax error: operand expected (error token is "~")'],
    ["*2", '*2: syntax error: operand expected (error token is "*2")'],
    ["? 1", '? 1: syntax error: operand expected (error token is "? 1")'],
    ["@", '@: syntax error: operand expected (error token is "@")'],
    ["#", '#: syntax error: operand expected (error token is "#")'],
    ["$", '$: syntax error: operand expected (error token is "$")'],
    ["'1'", `'1': syntax error: operand expected (error token is "'1'")`],
    ["1 */ 2", '1 */ 2: syntax error: operand expected (error token is "/ 2")'],
    ["1 <=> 2", '1 <=> 2: syntax error: operand expected (error token is "> 2")'],
    ["1 >< 2", '1 >< 2: syntax error: operand expected (error token is "< 2")'],
    ["1 & & 2", '1 & & 2: syntax error: operand expected (error token is "& 2")'],
    ["1 && && 2", '1 && && 2: syntax error: operand expected (error token is "&& 2")'],
    ["a **= 2", 'a **= 2: syntax error: operand expected (error token is "= 2")'],
    ["5++", '5++: syntax error: operand expected (error token is "+")'],
    ["1--", '1--: syntax error: operand expected (error token is "-")'],
    ["x++++", 'x++++: syntax error: operand expected (error token is "+")'],
    ["(x)++", '(x)++: syntax error: operand expected (error token is "+")'],
    ["1 2", '1 2: syntax error in expression (error token is "2")'],
    ["x y", 'x y: syntax error in expression (error token is "y")'],
    ["a b c 08", 'a b c 08: value too great for base (error token is "08")'],
    ["(1 + 2) 3", '(1 + 2) 3: syntax error in expression (error token is "3")'],
    ["1 ? 2 : 3 : 4", '1 ? 2 : 3 : 4: syntax error in expression (error token is ": 4")'],
    ["1.5", '1.5: syntax error: invalid arithmetic operator (error token is ".5")'],
    ["a.b", 'a.b: syntax error: invalid arithmetic operator (error token is ".b")'],
    ["1;2", '1;2: syntax error: invalid arithmetic operator (error token is ";2")'],
    ["1 $", '1 $: syntax error: invalid arithmetic operator (error token is "$")'],
    ["(1 2)", '(1 2): missing `)\' (error token is "2)")'],
    ["1 ? 2", '1 ? 2: `:\' expected for conditional expression (error token is "2")'],
    ["1 ?", '1 ?: expression expected (error token is "?")'],
    ["1 ? :", '1 ? :: expression expected (error token is ":")'],
    ["5=3", '5=3: attempted assignment to non-variable (error token is "=3")'],
    ["1 = 2", '1 = 2: attempted assignment to non-variable (error token is "= 2")'],
    ["1 =< 2", '1 =< 2: attempted assignment to non-variable (error token is "=< 2")'],
    ["1 <<= 2", '1 <<= 2: attempted assignment to non-variable (error token is "<<= 2")'],
    ["a + b = 5", 'a + b = 5: attempted assignment to non-variable (error token is "= 5")'],
    ["(a) = 5", '(a) = 5: attempted assignment to non-variable (error token is "= 5")'],
    ["x++ = 5", 'x++ = 5: attempted assignment to non-variable (error token is "= 5")'],
    ["--x=7", '--x=7: attempted assignment to non-variable (error token is "=7")'],
    ["++x++", '++x++: ++: assignment requires lvalue (error token is "++")'],
    ["--x--", '--x--: --: assignment requires lvalue (error token is "--")'],
    ["09", '09: value too great for base (error token is "09")'],
    ["1 + 09 * 2", '1 + 09: value too great for base (error token is "09")'],
    ["x 09", 'x 09: value too great for base (error token is "09")'],
    ["2#102 - 1", '2#102: value too great for base (error token is "2#102")'],
    ["0x1G", '0x1G: value too great for base (error token is "0x1G")'],
    ["1e3", '1e3: value too great for base (error token is "1e3")'],
    ["1_000", '1_000: value too great for base (error token is "1_000")'],
    ["16#", '16#: invalid integer constant (error token is "16#")'],
    ["65#1", '65#1: invalid arithmetic base (error token is "65#1")'],
    ["1#1", '1#1: invalid arithmetic base (error token is "1#1")'],
    ["2#1#1", '2#1#1: invalid number (error token is "2#1#1")'],
  ]);

  TestBuilder.command`x=3; y=; echo $((x)) $(($x)) $((x + 1)) $((x * x)) $((unset_var)) $((y)) $((unset_var + 1))`
    .stdout("3 3 4 9 0 0 1\n")
    .runAsTest("a name is a variable, and one that is unset or empty is 0");

  TestBuilder.command`echo $((PORT + 1)) $((PORT_$PORT))`
    .env({ ...bunEnv, PORT: "3000", PORT_3000: "7" })
    .stdout("3001 7\n")
    .runAsTest("an environment variable is a variable, and $name can end a name");

  // bash reads the value of a variable as an expression of its own: 9, 7 and 5.
  TestBuilder.command`x="1 + 2"; echo $((x * 3)); echo $(($x * 3)); a=b; b=5; echo $((a)); c=08; echo $((c + 1)); d=" -12 "; e=0x1F; echo $((d + e))`
    .stdout("19\n")
    .stderr(
      'bun: 1 + 2: not an integer (error token is "1 + 2")\n' +
        'bun: 1 + 2: not an integer (error token is "1 + 2")\n' +
        'bun: b: not an integer (error token is "b")\n' +
        'bun: 08: value too great for base (error token is "08")\n',
    )
    .runAsTest("the value of a variable has to be an integer");

  TestBuilder.command`n=-1; x=5; echo $((x-$n)) $x $((2*$n)) $(($n ** 2)) $(( $(echo " 4 ") + 1 )) $((1-$((0-5)))) $(( $unset + 1 ))`
    .stdout("6 5 -2 1 5 6 1\n")
    .runAsTest("what an expansion adds is one operand, with its sign");

  TestBuilder.command`m=08; h=ff; i=2; count_2=7; echo $((10#$m)) $((0x$h)) $((16#$h)) $((count_$i)) $((1$i * 2))`
    .stdout("8 255 255 7 24\n")
    .runAsTest("an expansion can end a number or a name that the script starts");

  // bash pastes the text in: 3, then x is 9, then 2.
  TestBuilder.command`op="+"; echo $((1 $op 2)); n="x=9"; echo $(($n)); echo $(( $(echo 1 + 1) )); h=ff; echo $(($h)); echo "x=$x"`
    .stdout("x=\n")
    .stderr(
      'bun: +: not an integer (error token is "+")\n' +
        'bun: x=9: not an integer (error token is "x=9")\n' +
        'bun: 1 + 1: not an integer (error token is "1 + 1")\n' +
        'bun: ff: not an integer (error token is "ff")\n',
    )
    .runAsTest("an expansion that is not a number is an error, and is not evaluated");

  TestBuilder.command`x="1 +"; echo $((0 && x)) $((1 || x)) $((1 ? 2 : x))`
    .stdout("0 1 2\n")
    .runAsTest("a variable in an operand that is not evaluated is not read");

  TestBuilder.command`echo $((x = 5)) $x; echo $((x += 2)) $((x -= 1)) $((x *= 3)) $((x /= 4)) $((x %= 3)) $((x <<= 3)) $((x >>= 1)) $((x |= 3)) $((x &= 6)) $((x ^= 5)) $x`
    .stdout("5 5\n7 6 18 4 1 8 4 7 6 3 3\n")
    .runAsTest("assignments set a shell variable");

  TestBuilder.command`x=6; echo $((x += 3)) $((x -= 5)) $((x |= 5)) $((x ^= 6)) $((x &= 6)) $x`
    .stdout("9 4 5 3 2 2\n")
    .runAsTest("each compound assignment is its own operator");

  TestBuilder.command`echo $((a = b = 4, a + b)) $a $b; echo $((i++)) $((i++)) $((++i)) $((i--)) $((--i)) $i`
    .stdout("8 4 4\n0 1 3 3 1 1\n")
    .runAsTest("chained assignments, ++ and --");

  TestBuilder.command`x="1 +"; echo $((x = 7)) $x`
    .stdout("7 7\n")
    .runAsTest("an assignment does not evaluate what the variable held");

  TestBuilder.command`x=5; echo $((0 && (x = 9))) $((1 || x++)) $((1 ? 7 : (x = 1))) $((0 ? x-- : 8)) $x`
    .stdout("0 1 7 8 5\n")
    .runAsTest("an operand that is not evaluated assigns nothing");

  TestBuilder.command`x=1; echo $(echo $((x += 1))) $x; (echo $((x += 10))); echo $x`
    .stdout("2 1\n11\n1\n")
    .runAsTest("an assignment in a command substitution or a subshell stays there");

  TestBuilder.command`echo "sum: $((1 + 2))" 'lit: $((1 + 2))' pre$((1 + 2))post $((1 + 2))$((3 + 4)) "$((3))$((4))" a$((1)){b,c}`
    .stdout("sum: 3 lit: $((1 + 2)) pre3post 37 34 a1b a1c\n")
    .runAsTest("in a word, in quotes and next to other parts of a word");

  TestBuilder.command`echo $((2*3)) $((6/2)) $((1<2)) $((1>2)) $((1&1)) $((1|2)) $((1?2:3)) $((1,2)) $((~0)) $((5%3)) $((16#ff)); ls`
    .ensureTempDir()
    .stdout("6 3 1 0 1 3 2 2 -1 2 255\n")
    .runAsTest("what is a glob, a redirect or a pipe in a command is an operator in an expression");

  TestBuilder.command`echo $(( )) $(()) $((
    1 +
    2
  )) $(("1" + "2"))`
    .stdout("0 0 3 3\n")
    .runAsTest("an empty expression is 0, and newlines and double quotes are dropped");

  TestBuilder.command`n=$((6 * 7)); echo $n; m=a$((n + 1))b; echo $m; export E=$((2 ** 5)); ${BUN} -e "console.log(process.env.E)"; F=$((n / 2)) ${BUN} -e "console.log(process.env.F)"`
    .stdout("42\na43b\n32\n21\n")
    .runAsTest("as the value of an assignment");

  TestBuilder.command`i=0; while [[ $i -lt 3 ]]; do echo $i; i=$((i + 1)); done; echo end $i`
    .stdout("0\n1\n2\nend 3\n")
    .runAsTest("counts the rounds of a while loop");

  TestBuilder.command`for i in $((1 + 1)) $((2 + 2)); do echo $i; done; [[ $((2 + 2)) -eq 4 ]] && echo yes; echo $((1 + 2)) | cat`
    .stdout("2\n4\nyes\n3\n")
    .runAsTest("in the words of a for loop, in [[ ]] and in a pipeline");

  TestBuilder.command`echo hi > out$((1 + 1)).txt; cat out2.txt`
    .ensureTempDir()
    .stdout("hi\n")
    .runAsTest("in the target of a redirect");

  TestBuilder.command`echo $(( $(echo 2) * 3 )) $((1 + $((2 * 3)))) $(echo $((1 + 1))) $(( (1 + 2) * 3 )) $(((1 + 2) * 3))`
    .stdout("6 7 2 9 9\n")
    .runAsTest("with a command substitution, nested, and with parentheses");

  TestBuilder.command`echo $((echo hi); echo there) $((echo sub) | cat)`
    .stdout("hi there sub\n")
    .runAsTest("$(( that no )) closes is a command substitution that starts with a subshell");

  TestBuilder.command`echo a $((1/0)) b; echo next`
    .stdout("next\n")
    .stderr('bun: 1/0: division by 0 (error token is "0")\n')
    .exitCode(0)
    .runAsTest("an error fails its command, and the script goes on");

  TestBuilder.command`x=1; echo $((x = 2, 1/0)); echo $x; echo $((1/0)) || echo or`
    .stdout("2\nor\n")
    .stderr('bun: x = 2, 1/0: division by 0 (error token is "0")\nbun: 1/0: division by 0 (error token is "0")\n')
    .runAsTest("what an expression assigned before its error stays assigned");

  TestBuilder.command`x=$((1/0)); echo "x=$x"; FOO=$((1 +)) echo never; echo $((1 + $((2 *))))`
    .stdout("x=\n")
    .stderr(
      'bun: 1/0: division by 0 (error token is "0")\n' +
        'bun: 1 +: syntax error: operand expected (error token is "+")\n' +
        'bun: 2 *: syntax error: operand expected (error token is "*")\n',
    )
    .exitCode(1)
    .runAsTest("an error in the value of an assignment is printed, and nothing is assigned or run");

  test("a failed assignment keeps the old value, also when stderr is captured", async () => {
    const { stdout, stderr, exitCode } = await $`x=1; x=$((1/0)); echo "x=$x"; y=$((1 +))`.quiet();
    expect({ stdout: stdout.toString(), stderr: stderr.toString(), exitCode }).toEqual({
      stdout: "x=1\n",
      stderr:
        'bun: 1/0: division by 0 (error token is "0")\n' +
        'bun: 1 +: syntax error: operand expected (error token is "+")\n',
      exitCode: 1,
    });
  });

  TestBuilder.command`for i in $((1/0)); do echo never; done; [[ $((1/0)) -eq 0 ]] && echo never; echo never > $((1/0)); echo end`
    .ensureTempDir()
    .stdout("end\n")
    .stderr('bun: 1/0: division by 0 (error token is "0")\n'.repeat(3))
    .runAsTest("an error in a for loop, in [[ ]] and in a redirect");

  test("what is in a command substitution of an expression does not end the expression", async () => {
    // Backticks cannot be written in this template. These scripts are what a .sh file has.
    const run = async (script: string) => {
      const { stdout, stderr, exitCode } = await $`${{ raw: script }}`.quiet();
      return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
    };
    expect(await run('echo $(( $(echo "$(echo "1)")" | wc -c) + 1 ))')).toEqual({
      stdout: "4\n",
      stderr: "",
      exitCode: 0,
    });
    expect(await run("echo $(( $(echo 1 # it's (\n) + 1 ))")).toEqual({ stdout: "2\n", stderr: "", exitCode: 0 });
    expect(await run("echo $(( `echo '))'` + 1 ))")).toEqual({
      stdout: "",
      stderr: 'bun: )): not an integer (error token is "))")\n',
      exitCode: 1,
    });
    expect(await run("x=$(( 10 - `echo 4` )); echo $x $(( 1 + `echo 1` )) $((`echo 2`*`echo 3`))")).toEqual({
      stdout: "6 2 6\n",
      stderr: "",
      exitCode: 0,
    });
    // No `))` closes these: they are command substitutions, as they were before there was arithmetic.
    expect(await run('echo $((echo "$(echo "))")"); echo b)')).toEqual({ stdout: ")) b\n", stderr: "", exitCode: 0 });
    expect(await run("echo $((echo '))'); echo b)")).toEqual({ stdout: ")) b\n", stderr: "", exitCode: 0 });
  });

  test("in a script that is not ASCII", async () => {
    expect(await $`${{ raw: 'x=4; echo "é$((1 + 2))é" 日本$((x * x))語 $(( $(echo 2 é | wc -w) + 1 ))' }}`.text()).toBe(
      "é3é 日本16語 3\n",
    );
  });

  test("parentheses, signs, **, ?: and assignments nest 128 deep", async () => {
    const nested = (open: string, close: string, count: number) =>
      $`${{ raw: `echo $((${open.repeat(count)}1${close.repeat(count)}))` }}`.quiet();
    for (const [open, close, value] of [
      ["- ", "", "1"],
      ["(", ")", "1"],
      ["1 ? ", " : 0", "1"],
      ["x = ", "", "1"],
      ["1 ** ", "", "1"],
    ]) {
      // Signs take the least stack for each level, so they say where the limit is.
      const ok = await nested(open, close, open === "- " ? 128 : 64);
      expect({ stdout: ok.stdout.toString(), stderr: ok.stderr.toString(), exitCode: ok.exitCode }).toEqual({
        stdout: value + "\n",
        stderr: "",
        exitCode: 0,
      });
      const tooDeep = await nested(open, close, 129);
      expect(tooDeep.stderr.toString()).toContain(": expression recursion level exceeded (error token is ");
      expect(tooDeep.stdout.toString()).toBe("");
      expect(tooDeep.exitCode).toBe(1);
    }
    // Operators that group from the left do not nest.
    const sum = await $`${{ raw: `echo $((${"1 + ".repeat(5000)}1))` }}`.quiet();
    expect(sum.stdout.toString()).toBe("5001\n");
  });

  describe("interpolated values", () => {
    test("a number is a number", async () => {
      const n = 20;
      expect(
        await $`x=5; echo $((${n} + ${1} * 2)) $((${"0x10"} + ${-5})) $((${10n} ** 2)) "$((${n}))" $((x-${-1})) $x`.text(),
      ).toBe("22 11 100 20 6 5\n");
    });

    test("a value can end a number that the script starts", async () => {
      expect(await $`echo $((10#${"08"})) $((0x${"ff"})) $((${"1"}${"0"} * 2)) $((${" 7 "} + 1))`.text()).toBe(
        "8 255 20 8\n",
      );
    });

    // What is not a number could read a variable (`x`), assign one (`x=9`, `x++`) or be an expression.
    test.each([
      "1 + 1",
      "x=9",
      "x++",
      "x",
      "1.5",
      "",
      "1;",
      "$x",
      "(1)",
      "-",
      "12px",
      "1e3",
      "08",
      "0xZZ",
      "€x++".slice(1),
      1.5,
      NaN,
      Infinity,
      true,
      null,
      undefined,
    ])("%p is an error", async value => {
      let error: Error | undefined;
      try {
        await $`x=5; echo $((${value})) $x`.quiet();
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).toBe("Interpolated value in arithmetic expansion must be an integer");
    });

    test("the error comes before the script runs", async () => {
      using dir = tempDir("shell-arith", {});
      let error: Error | undefined;
      try {
        await $`echo ran > ran.txt; echo $((${"x"}))`.cwd(String(dir)).quiet();
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).toBe("Interpolated value in arithmetic expansion must be an integer");
      expect(await Bun.file(join(String(dir), "ran.txt")).exists()).toBe(false);
    });

    test("a JavaScript object is an error", async () => {
      let error: Error | undefined;
      try {
        await $`echo $((${new Uint8Array(1)} + 1))`.quiet();
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).toBe("JS object reference not allowed in arithmetic expansion");
    });

    test("raw text is part of the expression", async () => {
      expect(await $`x=5; echo $((${{ raw: "1 + 1" }} * 2)) $((${{ raw: "x++" }})) $x`.text()).toBe("3 5 6\n");
    });

    test("a value after raw text that opens an expression is still a value", async () => {
      for (const run of [
        () => $`x=5; echo $(${{ raw: "(" }}${"x++"})) $x`.quiet(),
        () => $`x=5; echo ${[{ raw: "$((" }, "x++", { raw: "))" }]} $x`.quiet(),
      ]) {
        let error: Error | undefined;
        try {
          await run();
        } catch (e) {
          error = e as Error;
        }
        expect(error?.message).toBe("Interpolated value in arithmetic expansion must be an integer");
      }
    });

    test("a value through a variable or a command is not evaluated either", async () => {
      const { stdout, stderr } =
        await $`n=${"x=9"}; echo $((n + 1)); echo $(($n + 1)); echo $(( $(echo ${"x=9"}) )); echo "x=$x"`.quiet();
      expect({ stdout: stdout.toString(), stderr: stderr.toString() }).toEqual({
        stdout: "x=\n",
        stderr: 'bun: x=9: not an integer (error token is "x=9")\n'.repeat(3),
      });
    });

    test("values outside an expression are what they were", async () => {
      const values = ["if", "a b", "x++", "*", "$x", "name"];
      expect(await $`x=$((1 + 1)); echo ${values} ${"x"}=1 $x`.text()).toBe("if a b x++ * $x name x=1 2\n");
      // A value without a special character is still pasted into its word.
      expect(
        await $`x=$((1 + 1)); FOO${"BAR"}=$x; echo $FOOBAR; [[ 1 -${"eq"} 1 ]] && echo yes; for it${"em"} in a b; do echo $item; done`.text(),
      ).toBe("2\nyes\na\nb\n");
      // In a command substitution of an expression, a value is an argument as anywhere else.
      expect(await $`echo $(( $(echo ${"2"} ${"x++"} | wc -w) + 1 ))`.text()).toBe("3\n");
    });
  });
});

describe("condexprs", () => {
  TestBuilder.command`[[ -f package.json ]] && echo yes!`.file("package.json", "hi").stdout("yes!\n").runAsTest("-f");
  TestBuilder.command`[[ -f mumbo.jumbo ]] && echo yes!`.exitCode(1).runAsTest("-f non-existent");
  TestBuilder.command`[[ -f mydir ]] && echo yes!`.directory("mydir").exitCode(1).runAsTest("-f directory");
  TestBuilder.command`[[ -f /dev/null ]] && echo yes!`.exitCode(1).runAsTest("-f character device");

  TestBuilder.command`[[ -d mydir ]] && echo yes!`.directory("mydir").stdout("yes!\n").runAsTest("-d");
  TestBuilder.command`[[ -d mumbo.jumbo ]] && echo yes!`.exitCode(1).runAsTest("-d non-existent");
  TestBuilder.command`[[ -d package.json ]] && echo yes!`
    .file("package.json", "hi")
    .exitCode(1)
    .runAsTest("-d regular file");

  TestBuilder.command`[[ -c /dev/null ]] && echo yes!`.stdout("yes!\n").runAsTest("-c");
  TestBuilder.command`[[ -c lol ]] && echo yes!`.exitCode(1).file("lol", "lol").runAsTest("-c not character device");
  TestBuilder.command`[[ -c mumbo.jumbo ]] && echo yes!`.exitCode(1).runAsTest("-c non-existent");

  TestBuilder.command`FOO=""; [[ -z $FOO ]] && echo yes!`.stdout("yes!\n").runAsTest("-z");
  TestBuilder.command`[[ -z "skldjfldsf" ]] && echo yes!`.exitCode(1).runAsTest("-z fail");

  TestBuilder.command`FOO="lkjdflskdjf"; [[ -n $FOO ]] && echo yes!`.stdout("yes!\n").runAsTest("-n");
  TestBuilder.command`FOO="" [[ -n $FOO ]] && echo yes!`.exitCode(1).runAsTest("-n fail");

  TestBuilder.command`[[ -n hey ]] | echo hi | cat`.stdout("hi\n").runAsTest("precedence: pipeline");

  TestBuilder.command`[[ foo == foo ]] && echo yes!`.stdout("yes!\n").runAsTest("==");
  TestBuilder.command`[[ foo == lol ]] && echo yes!`.exitCode(1).runAsTest("== fail");
  TestBuilder.command`[[ foo != foo ]] && echo yes!`.exitCode(1).runAsTest("!= fail");
  TestBuilder.command`[[ lmao != foo ]] && echo yes!`.stdout("yes!\n").runAsTest("!=");

  TestBuilder.command`LOL=; [[ $LOl == $LOL ]] && echo yes!`.stdout("yes!\n").runAsTest("== empty");
  TestBuilder.command`LOL=; [[ $LOl != $LOL ]] && echo yes!`.exitCode(1).runAsTest("!= empty");

  TestBuilder.command`[[ foo = foo ]] && echo yes!`.stdout("yes!\n").runAsTest("= is the same as ==");
  TestBuilder.command`[[ foo = bar ]] && echo yes!`.exitCode(1).runAsTest("= fail");

  TestBuilder.command`[[ -e package.json ]] && echo yes!`
    .file("package.json", "hi")
    .stdout("yes!\n")
    .runAsTest("-e file");
  TestBuilder.command`[[ -e mydir ]] && echo yes!`.directory("mydir").stdout("yes!\n").runAsTest("-e directory");
  TestBuilder.command`[[ -e /dev/null ]] && echo yes!`.stdout("yes!\n").runAsTest("-e character device");
  TestBuilder.command`[[ -e mumbo.jumbo ]] && echo yes!`.exitCode(1).runAsTest("-e non-existent");
  TestBuilder.command`[[ -e "" ]] && echo yes!`.exitCode(1).runAsTest("-e empty string");

  TestBuilder.command`[[ -s package.json ]] && echo yes!`.file("package.json", "hi").stdout("yes!\n").runAsTest("-s");
  TestBuilder.command`[[ -s empty.txt ]] && echo yes!`.file("empty.txt", "").exitCode(1).runAsTest("-s empty file");
  TestBuilder.command`[[ -s mumbo.jumbo ]] && echo yes!`.exitCode(1).runAsTest("-s non-existent");

  TestBuilder.command`[[ -b /dev/null ]] && echo yes!`.exitCode(1).runAsTest("-b character device");
  TestBuilder.command`[[ -b mumbo.jumbo ]] && echo yes!`.exitCode(1).runAsTest("-b non-existent");
  TestBuilder.command`[[ -p package.json ]] && echo yes!`
    .file("package.json", "hi")
    .exitCode(1)
    .runAsTest("-p regular file");
  TestBuilder.command`[[ -S package.json ]] && echo yes!`
    .file("package.json", "hi")
    .exitCode(1)
    .runAsTest("-S regular file");
  TestBuilder.command`[[ -L package.json ]] && echo yes!`
    .file("package.json", "hi")
    .exitCode(1)
    .runAsTest("-L regular file");
  TestBuilder.command`[[ -L mumbo.jumbo ]] && echo yes!`.exitCode(1).runAsTest("-L non-existent");

  TestBuilder.command`if [[ -e package.json ]]; then echo exists; else echo missing; fi`
    .file("package.json", "hi")
    .stdout("exists\n")
    .runAsTest("-e inside if");

  test("-L and -h test the link itself, everything else follows it", async () => {
    using dir = tempDir("condexpr-symlink", { "target.txt": "hi" });
    const cwd = String(dir);
    symlinkSync("target.txt", join(cwd, "link"));
    symlinkSync("does-not-exist", join(cwd, "dangling"));

    const results = {
      "-L link": (await $`[[ -L link ]]`.cwd(cwd)).exitCode,
      "-h link": (await $`[[ -h link ]]`.cwd(cwd)).exitCode,
      "-L dangling": (await $`[[ -L dangling ]]`.cwd(cwd)).exitCode,
      "-h dangling": (await $`[[ -h dangling ]]`.cwd(cwd)).exitCode,
      "-L target.txt": (await $`[[ -L target.txt ]]`.cwd(cwd)).exitCode,
      "-e link": (await $`[[ -e link ]]`.cwd(cwd)).exitCode,
      "-f link": (await $`[[ -f link ]]`.cwd(cwd)).exitCode,
      "-e dangling": (await $`[[ -e dangling ]]`.cwd(cwd)).exitCode,
      "link -ef target.txt": (await $`[[ link -ef target.txt ]]`.cwd(cwd)).exitCode,
    };

    expect(results).toEqual({
      "-L link": 0,
      "-h link": 0,
      "-L dangling": 0,
      "-h dangling": 0,
      "-L target.txt": 1,
      "-e link": 0,
      "-f link": 0,
      "-e dangling": 1,
      "link -ef target.txt": 0,
    });
  });

  test("-nt and -ot compare modification times", async () => {
    using dir = tempDir("condexpr-mtime", { "old.txt": "", "new.txt": "" });
    const cwd = String(dir);
    utimesSync(join(cwd, "old.txt"), 1_000_000, 1_000_000);
    utimesSync(join(cwd, "new.txt"), 2_000_000, 2_000_000);

    const results = {
      "new -nt old": (await $`[[ new.txt -nt old.txt ]]`.cwd(cwd)).exitCode,
      "old -nt new": (await $`[[ old.txt -nt new.txt ]]`.cwd(cwd)).exitCode,
      "new -nt new": (await $`[[ new.txt -nt new.txt ]]`.cwd(cwd)).exitCode,
      "new -nt missing": (await $`[[ new.txt -nt missing.txt ]]`.cwd(cwd)).exitCode,
      "missing -nt new": (await $`[[ missing.txt -nt new.txt ]]`.cwd(cwd)).exitCode,
      "missing -nt missing": (await $`[[ missing.txt -nt also-missing.txt ]]`.cwd(cwd)).exitCode,
      "old -ot new": (await $`[[ old.txt -ot new.txt ]]`.cwd(cwd)).exitCode,
      "new -ot old": (await $`[[ new.txt -ot old.txt ]]`.cwd(cwd)).exitCode,
      "old -ot old": (await $`[[ old.txt -ot old.txt ]]`.cwd(cwd)).exitCode,
      "missing -ot old": (await $`[[ missing.txt -ot old.txt ]]`.cwd(cwd)).exitCode,
      "old -ot missing": (await $`[[ old.txt -ot missing.txt ]]`.cwd(cwd)).exitCode,
      "empty -ot old": (await $`[[ "" -ot old.txt ]]`.cwd(cwd)).exitCode,
    };

    expect(results).toEqual({
      "new -nt old": 0,
      "old -nt new": 1,
      "new -nt new": 1,
      "new -nt missing": 0,
      "missing -nt new": 1,
      "missing -nt missing": 1,
      "old -ot new": 0,
      "new -ot old": 1,
      "old -ot old": 1,
      "missing -ot old": 0,
      "old -ot missing": 1,
      "empty -ot old": 0,
    });
  });

  test("-ef is true when both names refer to the same file", async () => {
    using dir = tempDir("condexpr-ef", { "a.txt": "a", "b.txt": "b" });
    const cwd = String(dir);
    linkSync(join(cwd, "a.txt"), join(cwd, "hardlink.txt"));

    const results = {
      "a -ef ./a": (await $`[[ a.txt -ef ./a.txt ]]`.cwd(cwd)).exitCode,
      "a -ef hardlink": (await $`[[ a.txt -ef hardlink.txt ]]`.cwd(cwd)).exitCode,
      "a -ef b": (await $`[[ a.txt -ef b.txt ]]`.cwd(cwd)).exitCode,
      "a -ef missing": (await $`[[ a.txt -ef missing.txt ]]`.cwd(cwd)).exitCode,
      "missing -ef missing": (await $`[[ missing.txt -ef missing.txt ]]`.cwd(cwd)).exitCode,
    };

    expect(results).toEqual({
      "a -ef ./a": 0,
      "a -ef hardlink": 0,
      "a -ef b": 1,
      "a -ef missing": 1,
      "missing -ef missing": 1,
    });
  });

  test.skipIf(isWindows)("-p matches a named pipe and -S a socket", async () => {
    using dir = tempDir("condexpr", { "regular.txt": "" });
    const cwd = String(dir);
    expect((await $`mkfifo fifo`.cwd(cwd)).exitCode).toBe(0);
    using listener = Bun.listen({ unix: join(cwd, "sock"), socket: { data() {} } });

    const results = {
      "-p fifo": (await $`[[ -p fifo ]]`.cwd(cwd)).exitCode,
      "-e fifo": (await $`[[ -e fifo ]]`.cwd(cwd)).exitCode,
      "-f fifo": (await $`[[ -f fifo ]]`.cwd(cwd)).exitCode,
      "-S sock": (await $`[[ -S sock ]]`.cwd(cwd)).exitCode,
      "-e sock": (await $`[[ -e sock ]]`.cwd(cwd)).exitCode,
      "-p sock": (await $`[[ -p sock ]]`.cwd(cwd)).exitCode,
      "-S regular.txt": (await $`[[ -S regular.txt ]]`.cwd(cwd)).exitCode,
    };

    expect(results).toEqual({
      "-p fifo": 0,
      "-e fifo": 0,
      "-f fifo": 1,
      "-S sock": 0,
      "-e sock": 0,
      "-p sock": 1,
      "-S regular.txt": 1,
    });
  });

  TestBuilder.command`[[ 1 -eq 1 ]] && echo yes!`.stdout("yes!\n").runAsTest("-eq");
  TestBuilder.command`[[ 1 -eq 2 ]] && echo yes!`.exitCode(1).runAsTest("-eq fail");
  TestBuilder.command`[[ 1 -ne 2 ]] && echo yes!`.stdout("yes!\n").runAsTest("-ne");
  TestBuilder.command`[[ 2 -ne 2 ]] && echo yes!`.exitCode(1).runAsTest("-ne fail");
  TestBuilder.command`[[ 9 -lt 10 ]] && echo yes!`.stdout("yes!\n").runAsTest("-lt compares numbers, not strings");
  TestBuilder.command`[[ 10 -lt 9 ]] && echo yes!`.exitCode(1).runAsTest("-lt fail");
  TestBuilder.command`[[ 10 -le 10 ]] && echo yes!`.stdout("yes!\n").runAsTest("-le");
  TestBuilder.command`[[ 11 -le 10 ]] && echo yes!`.exitCode(1).runAsTest("-le fail");
  TestBuilder.command`[[ 10 -gt 9 ]] && echo yes!`.stdout("yes!\n").runAsTest("-gt");
  TestBuilder.command`[[ 9 -gt 10 ]] && echo yes!`.exitCode(1).runAsTest("-gt fail");
  TestBuilder.command`[[ 10 -ge 10 ]] && echo yes!`.stdout("yes!\n").runAsTest("-ge");
  TestBuilder.command`[[ 9 -ge 10 ]] && echo yes!`.exitCode(1).runAsTest("-ge fail");
  TestBuilder.command`[[ -1 -lt 0 ]] && echo yes!`.stdout("yes!\n").runAsTest("negative number as the first operand");
  TestBuilder.command`[[ 0 -gt -1 ]] && echo yes!`.stdout("yes!\n").runAsTest("negative number as the second operand");
  TestBuilder.command`[[ +7 -eq 7 ]] && echo yes!`.stdout("yes!\n").runAsTest("explicit plus sign");
  TestBuilder.command`[[ " 7 " -eq 7 ]] && echo yes!`
    .stdout("yes!\n")
    .runAsTest("whitespace around a number is ignored");
  TestBuilder.command`[[ 007 -eq 7 ]] && echo yes!`.stdout("yes!\n").runAsTest("leading zeros are decimal");
  TestBuilder.command`[[ $CONDEXPR_UNSET -eq 0 ]] && echo yes!`.stdout("yes!\n").runAsTest("empty operand counts as 0");
  TestBuilder.command`N=3; [[ $N -gt 2 ]] && echo yes!`.stdout("yes!\n").runAsTest("operands are expanded");
  TestBuilder.command`[[ ${5} -gt ${4} ]] && echo yes!`.stdout("yes!\n").runAsTest("interpolated JavaScript numbers");
  TestBuilder.command`[[ $(echo 3) -eq 3 ]] && echo yes!`.stdout("yes!\n").runAsTest("command substitution operand");
  TestBuilder.command`[[ 9223372036854775807 -gt 9223372036854775806 ]] && echo yes!`
    .stdout("yes!\n")
    .runAsTest("64-bit operands");
  TestBuilder.command`[[ abc -eq 1 ]] && echo yes!`
    .stderr("[[: abc: integer expression expected\n")
    .exitCode(1)
    .runAsTest("non-integer first operand");
  TestBuilder.command`[[ 1 -eq 1x ]] && echo yes!`
    .stderr("[[: 1x: integer expression expected\n")
    .exitCode(1)
    .runAsTest("non-integer second operand");
  TestBuilder.command`[[ 1 -eq - ]] && echo yes!`
    .stderr("[[: -: integer expression expected\n")
    .exitCode(1)
    .runAsTest("sign without digits");
  TestBuilder.command`[[ 99999999999999999999 -eq 1 ]] && echo yes!`
    .stderr("[[: 99999999999999999999: integer expression expected\n")
    .exitCode(1)
    .runAsTest("operand too large for 64 bits");
  TestBuilder.command`[[ 1 -eq a ]] || echo fell through`
    .stderr("[[: a: integer expression expected\n")
    .stdout("fell through\n")
    .runAsTest("a bad operand fails the test without aborting the script");

  describe.todo("ported from GNU bash", () => {
    TestBuilder.command`
    [[ foo > bar && $PWD -ef . ]]
    `
      .exitCode(0)
      .runAsTest("this one is straight out of the ksh88 book");

    TestBuilder.command`
    [[ x ]]
    `
      .exitCode(0)
      .runAsTest("[[ x ]] is equivalent to [[ -n x ]]");

    TestBuilder.command`[[ ! x ]]`.exitCode(1).runAsTest("# [[ ! x ]] is equivalent to [[ ! -n x ]]");

    // tests.ts

    TestBuilder.command`[[ ! x || x ]]`
      .exitCode(0)
      .runAsTest("! binds tighter than test/[ -- it binds to a term, not an expression");

    TestBuilder.command`
[[ ! 1 -eq 1 ]]; echo $?
[[ ! ! 1 -eq 1 ]]; echo $?
`
      .stdout("1")
      .stdout("0")
      .runAsTest("! toggles on and off rather than just setting an 'invert result' flag");

    TestBuilder.command`
[[ ! ! ! 1 -eq 1 ]]; echo $?
[[ ! ! ! ! 1 -eq 1 ]]; echo $?
`
      .stdout("1")
      .stdout("0")
      .runAsTest("! toggles on and off rather than just setting an 'invert result' flag");

    TestBuilder.command`[[ a ]]`.exitCode(0).runAsTest("parenthesized terms didn't work right until post-2.04");
    TestBuilder.command`[[ (a) ]]`.exitCode(0).runAsTest("parenthesized terms didn't work right until post-2.04");
    TestBuilder.command`[[ -n a ]]`.exitCode(0).runAsTest("parenthesized terms didn't work right until post-2.04");
    TestBuilder.command`[[ (-n a) ]]`.exitCode(0).runAsTest("parenthesized terms didn't work right until post-2.04");

    TestBuilder.command`[[ -n $UNSET ]]`.exitCode(1).runAsTest("unset variables don't need to be quoted");
    TestBuilder.command`[[ -z $UNSET ]]`.exitCode(0).runAsTest("unset variables don't need to be quoted");

    TestBuilder.command`[[ $TDIR == /usr/homes/* ]]`
      .exitCode(0)
      .runAsTest("the ==/= and != operators do pattern matching");
    TestBuilder.command`[[ $TDIR == /usr/homes/\\* ]]`
      .exitCode(1)
      .runAsTest("...but you can quote any part of the pattern to have it matched as a string");
    TestBuilder.command`[[ $TDIR == '/usr/homes/*' ]]`
      .exitCode(1)
      .runAsTest("...but you can quote any part of the pattern to have it matched as a string");

    TestBuilder.command`[[ -n $UNSET && $UNSET == foo ]]`
      .exitCode(1)
      .runAsTest("if the first part of && fails, the second is not executed");
    TestBuilder.command`[[ -z $UNSET && $UNSET == foo ]]`
      .exitCode(1)
      .runAsTest("if the first part of && fails, the second is not executed");

    TestBuilder.command`[[ -z $UNSET || -d $PWD ]]`
      .exitCode(0)
      .runAsTest("if the first part of || succeeds, the second is not executed");

    // TestBuilder.command`[[ -n $TDIR || $HOME -ef ${H*} ]]`.exitCode(0).runAsTest("if the rhs were executed, it would be an error");
    // TestBuilder.command`[[ -n $TDIR && -z $UNSET || $HOME -ef ${H*} ]]`.exitCode(0).runAsTest("if the rhs were executed, it would be an error");

    TestBuilder.command`[[ -n $TDIR && -n $UNSET || $TDIR -ef . ]]`
      .exitCode(0)
      .runAsTest("&& has a higher parsing precedence than ||");
    TestBuilder.command`[[ -n $TDIR || -n $UNSET && $PWD -ef xyz ]]`
      .exitCode(1)
      .runAsTest("...but expressions in parentheses may be used to override precedence rules");
    TestBuilder.command`[[ ( -n $TDIR || -n $UNSET ) && $PWD -ef xyz ]]`
      .exitCode(1)
      .runAsTest("...but expressions in parentheses may be used to override precedence rules");

    TestBuilder.command`
unset IVAR A
[[ 7 -gt $IVAR ]]
`
      .exitCode(0)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`
unset IVAR A
[[ $IVAR -gt 7 ]]
`
      .exitCode(1)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`
IVAR=4
[[ $IVAR -gt 7 ]]
`
      .exitCode(1)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`[[ 7 -eq 4+3 ]]`
      .exitCode(0)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`[[ 7 -eq 4+ ]]`
      .exitCode(1)
      .stdout('./cond.tests: line 122: [[: 4+: syntax error: operand expected (error token is "+")')
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`
IVAR=4+3
[[ $IVAR -eq 7 ]]
`
      .exitCode(0)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`
A=7
[[ $IVAR -eq A ]]
`
      .exitCode(0)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`[[ "$IVAR" -eq "7" ]]`
      .exitCode(0)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`
A=7
[[ "$IVAR" -eq "A" ]]
`
      .exitCode(0)
      .runAsTest(
        "some arithmetic tests for completeness -- see what happens with missing operands, bad expressions, makes sure arguments are evaluated as arithmetic expressions, etc.",
      );

    TestBuilder.command`
unset IVAR A
[[ $filename == *.c ]]
`
      .exitCode(1)
      .runAsTest("more pattern matching tests");

    TestBuilder.command`
filename=patmatch.c
[[ $filename == *.c ]]
`
      .exitCode(0)
      .runAsTest("more pattern matching tests");

    TestBuilder.command`
shopt -s extglob
arg=-7
[[ $arg == -+([0-9]) ]]
`
      .exitCode(0)
      .runAsTest("the extended globbing features may be used when matching patterns");

    TestBuilder.command`
shopt -s extglob
arg=-H
[[ $arg == -+([0-9]) ]]
`
      .exitCode(1)
      .runAsTest("the extended globbing features may be used when matching patterns");

    TestBuilder.command`
shopt -s extglob
arg=+4
[[ $arg == ++([0-9]) ]]
`
      .exitCode(0)
      .runAsTest("the extended globbing features may be used when matching patterns");

    TestBuilder.command`
STR=file.c
PAT=
if [[ $STR = $PAT ]]; then
        echo oops
fi
`.runAsTest("make sure the null string is never matched if the string is not null");

    TestBuilder.command`
STR=
PAT=
if [[ $STR = $PAT ]]; then
        echo ok
fi
`
      .stdout("ok")
      .runAsTest("but that if the string is null, a null pattern is matched correctly");

    // TestBuilder.command`
    // [[ jbig2dec-0.9-i586-001.tgz =~ ([^-]+)-([^-]+)-([^-]+)-0*([1-9][0-9]*)\.tgz ]]
    // echo ${BASH_REMATCH[1]}
    // `
    //   .stdout("jbig2dec")
    //   .runAsTest("test the regular expression conditional operator");

    // TestBuilder.command`
    // [[ jbig2dec-0.9-i586-001.tgz =~ \\([^-]+\\)-\\([^-]+\\)-\\([^-]+\\)-0*\\([1-9][0-9]*\\)\\.tgz ]]
    // echo ${BASH_REMATCH[1]}
    // `
    //   .runAsTest("this shouldn't echo anything");

    // TestBuilder.command`
    // LDD_BASH="       linux-gate.so.1 =>  (0xffffe000)
    //        libreadline.so.5 => /lib/libreadline.so.5 (0xb7f91000)
    //        libhistory.so.5 => /lib/libhistory.so.5 (0xb7f8a000)
    //        libncurses.so.5 => /lib/libncurses.so.5 (0xb7f55000)
    //        libdl.so.2 => /lib/libdl.so.2 (0xb7f51000)
    //        libc.so.6 => /lib/libc.so.6 (0xb7e34000)
    //        /lib/ld-linux.so.2 (0xb7fd0000)"
    // [[ "$LDD_BASH" =~ "libc" ]] && echo "found 1"
    // echo ${BASH_REMATCH[@]}
    // `
    //   .stdout("found 1")
    //   .stdout("libc")
    //   .runAsTest("test the regular expression conditional operator");

    // TestBuilder.command`
    // LDD_BASH="       linux-gate.so.1 =>  (0xffffe000)
    //        libreadline.so.5 => /lib/libreadline.so.5 (0xb7f91000)
    //        libhistory.so.5 => /lib/libhistory.so.5 (0xb7f8a000)
    //        libncurses.so.5 => /lib/libncurses.so.5 (0xb7f55000)
    //        libdl.so.2 => /lib/libdl.so.2 (0xb7f51000)
    //        libc.so.6 => /lib/libc.so.6 (0xb7e34000)
    //        /lib/ld-linux.so.2 (0xb7fd0000)"
    // [[ "$LDD_BASH" =~ libc ]] && echo "found 2"
    // echo ${BASH_REMATCH[@]}
    // `
    //   .stdout("found 2")
    //   .stdout("libc")
    //   .runAsTest("test the regular expression conditional operator");

    TestBuilder.command`
if [[ "123abc" == *?(a)bc ]]; then echo ok 42; else echo bad 42; fi
if [[ "123abc" == *?(a)bc ]]; then echo ok 43; else echo bad 43; fi
`
      .stdout("ok 42")
      .stdout("ok 43")
      .runAsTest("bug in all versions up to and including bash-2.05b");

    // TestBuilder.command`
    // match() { [[ $ 1 == $2 ]]; }
    // match $'? *x\1y\177z' $'??\\*\\x\\\1\\y\\\177\\z' || echo bad 44

    // foo=""
    // [[ bar == *"${foo,,}"* ]] && echo ok 1
    // [[ bar == *${foo,,}* ]] && echo ok 2

    // shopt -s extquote
    // bs='\\'
    // del=$'\177'
    // [[ bar == *$bs"$del"* ]] || echo ok 3
    // [[ "" == "$foo" ]] && echo ok 4
    // [[ "$del" == "${foo,,}" ]] || echo ok 5

    // # allow reserved words after a conditional command just because
    // if [[ str ]] then [[ str ]] fi
    // `
    //   .stdout("ok 1")
    //   .stdout("ok 2")
    //   .stdout("ok 3")
    //   .stdout("ok 4")
    //   .stdout("ok 5")
    //   .runAsTest("various tests");
  });
});

describe("subshell", () => {
  const registry = new TestRegistry().start();
  afterAll(() => registry.stop());

  const pkgjson = /* json */ `{
    "name": "install-test",
    "module": "index.ts",
    "type": "module",
    "dependencies": {
      "no-deps": "1.0.0"
    }
  }`;

  TestBuilder.command /* sh */ `
  mkdir install-test
  cd install-test
  echo ${pkgjson} > package.json
  ${BUN} i
  `
    .ensureTempDir()
    .stdout(out => expect(out).toInclude("+ no-deps@1.0.0"))
    .stderr(() => {})
    .exitCode(0)
    .env({ ...bunEnv, BUN_CONFIG_REGISTRY: registry.url })
    .runAsTest("install");

  TestBuilder.command /* sh */ `( ( ( ( echo HI! ) ) ) )`.stdout("HI!\n").runAsTest("multiple levels");
  TestBuilder.command /* sh */ `(
    echo HELLO! ;
    echo HELLO AGAIN!
    )`
    .stdout("HELLO!\nHELLO AGAIN!\n")
    .runAsTest("multiline");
  TestBuilder.command /* sh */ `(exit 42)`.exitCode(42).runAsTest("exit code");
  TestBuilder.command /* sh */ `(exit 42); echo hi`.exitCode(0).stdout("hi\n").runAsTest("exit code 2");
  TestBuilder.command /* sh */ `
  VAR1=VALUE1
  VAR2=VALUE2
  VAR3=VALUE3
  (
    echo $VAR1 $VAR2 $VAR3
    VAR1='you cant'
    VAR2='see me'
    VAR3='my time is now'
    echo $VAR1 $VAR2 $VAR3
  )
  echo $VAR1 $VAR2 $VAR3
  `
    .stdout("VALUE1 VALUE2 VALUE3\nyou cant see me my time is now\nVALUE1 VALUE2 VALUE3\n")
    .runAsTest("copy of environment");

  TestBuilder.command /* sh */ `
  mkdir foo
  (
    echo $PWD
    cd foo
    echo $PWD
  )
  echo $PWD
  `
    .ensureTempDir()
    .stdout(`$TEMP_DIR\n$TEMP_DIR${sep}foo\n$TEMP_DIR\n`)
    .runAsTest("does not change cwd");

  TestBuilder.command`
  BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log(process.env.FOO)"}

  (
    export FOO=bar
    BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log(process.env.FOO)"}
  )


  BUN_DEBUG_QUIET_LOGS=1 ${BUN} -e ${"console.log(process.env.FOO)"}
  `
    .stdout("undefined\nbar\nundefined\n")
    .runAsTest("does not modify export env of parent");

  TestBuilder.command`\(echo hi \)`.stderr("bun: command not found: (echo\n").exitCode(1).runAsTest("escaped subshell");
  TestBuilder.command`echo \\\(hi\\\)`.stdout("\\(hi\\)\n").runAsTest("escaped subshell 2");

  TestBuilder.command /* sh */ `
  mkdir dir
  (
    cd dir
    pwd | cat | cat
  )
  pwd
  `
    .ensureTempDir()
    .stdout(`$TEMP_DIR${sep}dir\n$TEMP_DIR\n`)
    .runAsTest("pipeline in subshell");

  TestBuilder.command /* sh */ `
  mkdir dir
  (pwd) | cat
  (cd dir; pwd) | cat
  pwd
  `
    .ensureTempDir()
    .stdout(`$TEMP_DIR\n$TEMP_DIR${sep}dir\n$TEMP_DIR\n`)
    .runAsTest("subshell in pipeline");

  TestBuilder.command /* sh */ `
  mkdir dir
  (pwd) | cat
  (cd dir; pwd) | cat
  pwd
  `
    .ensureTempDir()
    .stdout(`$TEMP_DIR\n$TEMP_DIR${sep}dir\n$TEMP_DIR\n`)
    .runAsTest("subshell in pipeline");

  TestBuilder.command /* sh */ `
  mkdir foo
  ( ( (cd foo ; pwd) | cat) ) | ( ( (cat) ) | cat )

  `
    .ensureTempDir()
    .stdout(`$TEMP_DIR${sep}foo\n`)
    .runAsTest("imbricated subshells and pipelines");

  TestBuilder.command /* sh */ `
  echo (echo)
  `
    .error("Unexpected token: `(`")
    .runAsTest("Invalid subshell use");

  describe("ported", () => {
    // test_oE 'effect of subshell'
    TestBuilder.command /* sh */ `
  a=1
  # (a=2; echo $a; exit; echo not reached)
  # NOTE: We actually implemented exit wrong so changing this for now until we fix it
  (a=2; echo $a; exit; echo reached)
  echo $a
  `
      .stdout("2\nreached\n1\n")
      .runAsTest("effect of subshell");

    // test_x -e 23 'exit status of subshell'
    TestBuilder.command /* sh */ `
  (true; exit 23)
  `
      .exitCode(23)
      .runAsTest("exit status of subshell");

    // test_oE 'redirection on subshell'
    TestBuilder.command /* sh */ `
  (echo 1; echo 2; echo 3; echo 4) >sub_out
  # (tail -n 2) <sub_out
  cat sub_out
  `
      .error("Subshells with redirections are currently not supported. Please open a GitHub issue.")
      // .stdout("1\n2\n3\n4\n")
      .runAsTest("redirection on subshell");

    // test_oE 'subshell ending with semicolon'
    TestBuilder.command /* sh */ `
(echo foo;)
`
      .stdout("foo\n")
      .runAsTest("subshell ending with semicolon");

    // test_oE 'subshell ending with asynchronous list'
    TestBuilder.command /* sh */ `
mkfifo fifo1
(echo foo >fifo1&)
cat fifo1
`
      .stdout("foo\n")
      .todo(
        "a redirect target is opened on the shell's thread, so `>fifo1` waits there for a reader that `cat` never gets to be",
      )
      .runAsTest("subshell ending with asynchronous list");

    // test_oE 'newlines in subshell'
    TestBuilder.command /* sh */ `
(
echo foo
)
`
      .stdout("foo\n")
      .runAsTest("newlines in subshell");

    // test_oE 'effect of brace grouping'
    TestBuilder.command /* sh */ `
a=1
{ a=2; echo $a; exit; echo not reached; }
echo $a
`
      .stdout("2\n1\n")
      .todo("brace grouping not implemented")
      .runAsTest("effect of brace grouping");

    // test_x -e 29 'exit status of brace grouping'
    TestBuilder.command /* sh */ `
{ true; sh -c 'exit 29'; }
`
      .exitCode(29)
      .todo("brace grouping not implemented")
      .runAsTest("exit status of brace grouping");

    // test_oE 'redirection on brace grouping'
    TestBuilder.command /* sh */ `
{ echo 1; echo 2; echo 3; echo 4; } >brace_out
{ tail -n 2; } <brace_out
`
      .stdout("3\n4\n")
      .todo("brace grouping not implemented")
      .runAsTest("redirection on brace grouping");

    // test_oE 'brace grouping ending with semicolon'
    TestBuilder.command /* sh */ `
{ echo foo; }
`
      .stdout("foo\n")
      .todo("brace grouping not implemented")
      .runAsTest("brace grouping ending with semicolon");

    // test_oE 'brace grouping ending with asynchronous list'
    TestBuilder.command /* sh */ `
mkfifo fifo1
{ echo foo >fifo1& }
cat fifo1
`
      .stdout("foo\n")
      .todo("brace grouping not implemented")
      .runAsTest("brace grouping ending with asynchronous list");

    // test_oE 'newlines in brace grouping'
    TestBuilder.command /* sh */ `
{
echo foo
}
`
      .stdout("foo\n")
      .todo("brace grouping not implemented")
      .runAsTest("newlines in brace grouping");
  });
});

describe("when a command fails", () => {
  let e: Bun.$.ShellError;

  beforeAll(async () => {
    $.throws(true);
    try {
      await Bun.$`false`;
    } catch (err) {
      e = err as Bun.$.ShellError;
    } finally {
      $.nothrow();
    }
  });

  it("is an Error instance", () => expect(e).toBeInstanceOf(Error));
  it("is a ShellError instance", () => expect(e).toBeInstanceOf(Bun.$.ShellError));
  it("has a stdout buffer", () => expect(e.stdout).toBeInstanceOf(Uint8Array));
  it("has a stderr buffer", () => expect(e.stderr).toBeInstanceOf(Uint8Array));
  it("has an exit code of 1", () => expect(e.exitCode).toBe(1));
  it("is named ShellError", () => expect(e.name).toBe("ShellError"));
});

describe("ShellError constructor", () => {
  test.failing("new $.ShellError()", () => {
    const e = new Bun.$.ShellError();
    expect(e).toBeInstanceOf(Bun.$.ShellError);
    expect(e).toBeInstanceOf(Error);

    // TODO(@DonIsaac) fix constructor
    expect(e.name).toBe("ShellError");
  });
});

describe("background commands", () => {
  // Answers every request once `count` of them are waiting, so commands that
  // run one after the other never get an answer.
  function rendezvous(count: number) {
    const waiting: (() => void)[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch() {
        const { promise, resolve } = Promise.withResolvers<void>();
        waiting.push(resolve);
        if (waiting.length === count) for (const go of waiting) go();
        await promise;
        return new Response("met");
      },
    });
    return { server, url: `http://localhost:${server.port}/` };
  }
  const meet = (url: string) => `console.log(await (await fetch(${JSON.stringify(url)})).text())`;

  test("a job runs at the same time as the command after it", async () => {
    const { server, url } = rendezvous(2);
    using _ = server;
    const { stdout, stderr, exitCode } = await $`${BUN} -e ${meet(url)} & ${BUN} -e ${meet(url)}`.quiet();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("met\nmet\n");
    expect(exitCode).toBe(0);
  });

  test("jobs run at the same time as each other, and wait waits for all of them", async () => {
    const { server, url } = rendezvous(3);
    using _ = server;
    const { stdout, stderr, exitCode } =
      await $`${BUN} -e ${meet(url)} & ${BUN} -e ${meet(url)} & ${BUN} -e ${meet(url)} & wait; echo after`.quiet();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("met\nmet\nmet\nafter\n");
    expect(exitCode).toBe(0);
  });

  TestBuilder.command`echo job & wait; echo after`.stdout("job\nafter\n").runAsTest("wait: the job is done first");

  TestBuilder.command`echo job &`.stdout("job\n").runAsTest("the script ends after its jobs");

  TestBuilder.command`echo job & echo main`
    .stdout(out => expect(sortedShellOutput(out)).toEqual(["job", "main"]))
    .runAsTest("the command after & runs too");

  TestBuilder.command`echo one &
echo two &
wait
echo three`
    .stdout(out => {
      const lines = out.split("\n");
      expect(lines.slice(0, 2).sort()).toEqual(["one", "two"]);
      expect(lines.slice(2)).toEqual(["three", ""]);
    })
    .runAsTest("a newline after &");

  describe("exit code", () => {
    TestBuilder.command`false &`.exitCode(0).runAsTest("the status of & is 0");
    TestBuilder.command`false & wait`.exitCode(0).runAsTest("wait answers 0 whatever the jobs did");
    TestBuilder.command`true & false`.exitCode(1).runAsTest("the last foreground command decides");
    TestBuilder.command`false & true`.exitCode(0).runAsTest("a failed job does not");
    TestBuilder.command`false && true &`.exitCode(0).runAsTest("& takes the whole && list");

    test("a failed job does not reject the promise", async () => {
      const { exitCode } = await $`false & wait`.throws(true);
      expect(exitCode).toBe(0);
    });
  });

  describe("the job has an environment of its own", () => {
    TestBuilder.command`x=launcher; x=job & wait; echo $x`.stdout("launcher\n").runAsTest("an assignment stays in it");

    TestBuilder.command`export X=job & wait; echo "[$X]"`.stdout("[]\n").runAsTest("an export stays in it");

    TestBuilder.command`cd sub & wait; pwd`.directory("sub").stdout("$TEMP_DIR\n").runAsTest("cd stays in it");

    TestBuilder.command`cd sub; pwd & cd ..; wait; pwd`
      .directory("sub")
      .stdout("$TEMP_DIR/sub\n$TEMP_DIR\n")
      .runAsTest("it keeps the directory it started in");

    // The job waits for `go` before it reads $x, and the launcher writes `go`
    // after it has changed $x.
    TestBuilder.command`x=before; (until [[ -e go ]]; do true; done; echo $x) & x=after; touch go; wait; echo $x`
      .ensureTempDir()
      .stdout("before\nafter\n")
      .runAsTest("it keeps the variables of the moment it started");

    TestBuilder.command`for i in 1 2 3; do (until [[ -e go ]]; do true; done; echo $i) & done; touch go; wait; echo end`
      .ensureTempDir()
      .stdout(out => {
        const lines = out.split("\n");
        expect(lines.slice(0, 3).sort()).toEqual(["1", "2", "3"]);
        expect(lines.slice(3)).toEqual(["end", ""]);
      })
      .runAsTest("each job of a loop has its own value of the variable");

    // As in bash: a simple command is still in the loops around it, so its
    // `break` says nothing. The loop is the launcher's and goes on.
    TestBuilder.command`for i in 1 2; do break & done; wait; echo $i`
      .stdout("2\n")
      .runAsTest("break in it does not leave the loop around the &");

    TestBuilder.command`for i in 1 2; do continue & echo $i; done; wait`
      .stdout("1\n2\n")
      .runAsTest("nor does continue skip a round of it");

    TestBuilder.command`for i in 1 2; do break | cat & wait; echo $i; done`
      .stdout("1\n2\n")
      .runAsTest("nor does a break in a pipeline");

    TestBuilder.command`for i in 1 2; do echo "[$(echo a; break; echo never)]" & wait; done`
      .stdout("[a]\n[a]\n")
      .runAsTest("break ends what is left of a command substitution in it");

    TestBuilder.command`for i in 1 2; do true && break & done; wait; echo $i`
      .stdout("2\n")
      .stderr("break: only meaningful in a loop\nbreak: only meaningful in a loop\n")
      .runAsTest("a compound job starts outside of the loop, as a subshell does");

    test("it keeps $PWD and $OLDPWD of the moment it started", async () => {
      using dir = tempDir("shell-job-pwd", { "a/x": "", "bb/x": "", "ccc/x": "" });
      const root = realpathSync(String(dir)).replaceAll("\\", "/");
      const go = `${root}/go`;
      // `bb` and `ccc`: the launcher moves on to a longer path, in a new buffer.
      const { stdout, stderr, exitCode } =
        await $`cd a; cd ../bb; (until [[ -e ${go} ]]; do true; done; echo "$OLDPWD $PWD"; pwd) & cd ../ccc; touch ${go}; wait; echo "$OLDPWD $PWD"`
          .cwd(root)
          .quiet();
      expect(stderr.toString()).toBe("");
      expect(stdout.toString()).toBe(`${root}/a ${root}/bb\n${root}/bb\n${root}/bb ${root}/ccc\n`);
      expect(exitCode).toBe(0);
    });

    test("it keeps the $PWD of .cwd()", async () => {
      using dir = tempDir("shell-job-cwd", { "api/x": "", "web/x": "" });
      const root = realpathSync(String(dir)).replaceAll("\\", "/");
      const go = `${root}/go`;
      const { stdout, stderr, exitCode } =
        await $`(until [[ -e ${go} ]]; do true; done; echo $PWD; pwd) & cd ../web; touch ${go}; wait`
          .cwd(`${root}/api`)
          .quiet();
      expect(stderr.toString()).toBe("");
      expect(stdout.toString()).toBe(`${root}/api\n${root}/api\n`);
      expect(exitCode).toBe(0);
    });

    test("it keeps the $PWD of a subshell that is gone", async () => {
      using dir = tempDir("shell-job-subshell-pwd", { "a/x": "" });
      const root = realpathSync(String(dir)).replaceAll("\\", "/");
      const go = `${root}/go`;
      const { stdout, stderr, exitCode } =
        await $`(cd a; until [[ -e ${go} ]]; do true; done && echo "job $PWD" &); echo main; touch ${go}`
          .cwd(root)
          .quiet();
      expect(stderr.toString()).toBe("");
      expect(stdout.toString()).toBe(`main\njob ${root}/a\n`);
      expect(exitCode).toBe(0);
    });
  });

  describe("what can be a job", () => {
    TestBuilder.command`echo a && echo b & wait; echo c`.stdout("a\nb\nc\n").runAsTest("an && list");
    TestBuilder.command`false || echo b & wait; echo c`.stdout("b\nc\n").runAsTest("an || list");
    TestBuilder.command`echo hi | cat & wait; echo after`.stdout("hi\nafter\n").runAsTest("a pipeline");
    TestBuilder.command`(echo a; echo b) & wait; echo c`.stdout("a\nb\nc\n").runAsTest("a subshell");
    TestBuilder.command`if true; then echo yes; else echo no; fi & wait; echo after`
      .stdout("yes\nafter\n")
      .runAsTest("an if");
    TestBuilder.command`for i in 1 2; do echo $i; done & wait; echo after`
      .stdout("1\n2\nafter\n")
      .runAsTest("a for loop");
    TestBuilder.command`i=0; while [[ $i -lt 2 ]]; do echo $i; i=$((i + 1)); done & wait; echo "after $i"`
      .stdout("0\n1\nafter 0\n")
      .runAsTest("a while loop");
    TestBuilder.command`[[ -n x ]] & wait; echo after`.stdout("after\n").runAsTest("a [[ ]]");
    TestBuilder.command`x=1 & wait; echo "[$x]"`.stdout("[]\n").runAsTest("an assignment");
    TestBuilder.command`echo hi > out.txt & wait; cat out.txt`
      .ensureTempDir()
      .stdout("hi\n")
      .runAsTest("a command with a redirect");
    TestBuilder.command`${BUN} -e ${"console.log('process')"} & wait; echo after`
      .stdout("process\nafter\n")
      .runAsTest("a process");
  });

  describe("where a job can start", () => {
    TestBuilder.command`if true; then echo a & fi; wait; echo b`.stdout("a\nb\n").runAsTest("in an if");
    TestBuilder.command`for i in 1 2 3; do echo $i & done; wait; echo end`
      .stdout(out => {
        const lines = out.split("\n");
        expect(lines.slice(0, 3).sort()).toEqual(["1", "2", "3"]);
        expect(lines.slice(3)).toEqual(["end", ""]);
      })
      .runAsTest("in a for loop");
    TestBuilder.command`(echo a & wait; echo b)`.stdout("a\nb\n").runAsTest("in a subshell");
    // The job reads its variables after the subshell that started it is gone.
    TestBuilder.command`(x=sub; until [[ -e go ]]; do true; done && echo "job $x" &); echo main; touch go`
      .ensureTempDir()
      .stdout("main\njob sub\n")
      .runAsTest("in a subshell that ends first");
    TestBuilder.command`(echo a & wait; echo b) & wait; echo c`.stdout("a\nb\nc\n").runAsTest("in a job");
    TestBuilder.command`(echo a & echo b) | cat`
      .stdout(out => expect(sortedShellOutput(out)).toEqual(["a", "b"]))
      .runAsTest("in a pipeline");
    TestBuilder.command`for i in $(seq 1 100); do echo $i & done; wait`
      .stdout(out =>
        expect(
          out
            .split("\n")
            .filter(Boolean)
            .map(Number)
            .sort((a, b) => a - b),
        ).toEqual(Array.from({ length: 100 }, (_, i) => i + 1)),
      )
      .runAsTest("a hundred at once");
  });

  describe("in a command substitution", () => {
    TestBuilder.command`echo "<$(echo a & wait; echo b)>"`.stdout("<a\nb>\n").runAsTest("wait");

    // The job writes after the script of the substitution has ended.
    TestBuilder.command`echo "<$( (until [[ -e go ]]; do true; done; echo late) & echo early; touch go)>"`
      .ensureTempDir()
      .stdout("<early\nlate>\n")
      .runAsTest("the substitution waits for its jobs");

    TestBuilder.command`echo $(echo a &) $(echo b & wait)`
      .stdout("a b\n")
      .runAsTest("& before the closing parenthesis");

    // The `wait` is parked in the substitution when its last job ends.
    TestBuilder.command`x=$( (until [[ -e go ]]; do true; done; echo a) & (until [[ -e go ]]; do true; done; echo b) & touch go; wait; echo c); echo "[$x]"`
      .ensureTempDir()
      .stdout(out => expect(["[a\nb\nc]\n", "[b\na\nc]\n"]).toContain(out))
      .runAsTest("wait for jobs that are still running");

    TestBuilder.command`echo "<$( (until [[ -e go ]]; do true; done && echo a & touch go; wait; echo b); echo c)>"`
      .ensureTempDir()
      .stdout("<a\nb\nc>\n")
      .runAsTest("wait in a subshell of it");

    // sh waits only while a job still holds the pipe. Here every job is waited for.
    TestBuilder.command`x=$( (until [[ -e go ]]; do true; done; echo done > marker) & echo started; touch go); cat marker; echo "[$x]"`
      .ensureTempDir()
      .stdout("done\n[started]\n")
      .runAsTest("also for a job whose output goes elsewhere");

    TestBuilder.command`x=$( (until [[ -e go ]]; do true; done; echo late) & touch go); echo "<$x>"`
      .ensureTempDir()
      .stdout("<late>\n")
      .runAsTest("also in an assignment");

    TestBuilder.command`echo "<$( ( (until [[ -e go ]]; do true; done; echo late) &) & touch go)>"`
      .ensureTempDir()
      .stdout("<late>\n")
      .runAsTest("and for the job of a job");

    TestBuilder.command`echo "<$( (until [[ -e go ]]; do true; done; echo late) &)>" & touch go; wait; echo end`
      .ensureTempDir()
      .stdout("<late>\nend\n")
      .runAsTest("and inside a job");
  });

  describe("stdin", () => {
    // `cat` gets the pipe, the job does not.
    TestBuilder.command`echo piped | (cat & wait)`.stdout("").runAsTest("is empty for a job");
    TestBuilder.command`echo piped | (echo "<$(cat)>" & wait)`.stdout("<>\n").runAsTest("and for a $( ) in it");
    TestBuilder.command`cat < in.txt & wait`
      .file("in.txt", "from a file\n")
      .stdout("from a file\n")
      .runAsTest("a redirect still gives it one");

    test("a job does not wait for the stdin of the script", async () => {
      // The stdin of this process stays open: a `cat` that read it would not end.
      await using proc = Bun.spawn({
        cmd: [
          BUN,
          "-e",
          `const { stdout } = await Bun.$\`cat & wait; echo after\`.quiet(); process.stdout.write(stdout);`,
        ],
        env: bunEnv,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      expect(stderr).toBe("");
      expect(stdout).toBe("after\n");
      expect(exitCode).toBe(0);
    });
  });

  describe("syntax", () => {
    TestBuilder.command`echo a &; echo b`.error('"&" ends a command, so ";" cannot follow it').runAsTest("& then ;");
    TestBuilder.command`echo a & && echo b`
      .error('"&" ends a command, so "&&" cannot follow it')
      .runAsTest("& then &&");
    TestBuilder.command`echo a & || echo b`
      .error('"&" ends a command, so "||" cannot follow it')
      .runAsTest("& then ||");
    TestBuilder.command`echo a & | cat`.error('"&" ends a command, so "|" cannot follow it').runAsTest("& then |");
    TestBuilder.command`echo a & & echo b`.error('"&" ends a command, so "&" cannot follow it').runAsTest("& then &");
    TestBuilder.command`& echo a`.error(true).runAsTest("& with no command");
    TestBuilder.command`echo a &> out.txt; cat out.txt`
      .ensureTempDir()
      .stdout("a\n")
      .runAsTest("&> is still a redirect");

    // A command takes one redirect, so this is how a job sends both streams to a file.
    TestBuilder.command`echo a &> out.txt & wait; cat out.txt`
      .ensureTempDir()
      .stdout("a\n")
      .runAsTest("&> and & together");
  });
});

function stringifyBuffer(buffer: Uint8Array): string {
  const sentinel = sentinelByte(buffer);
  const str = new TextDecoder().decode(buffer.slice(0, sentinel));
  return str;
}

function sentinelByte(buf: Uint8Array): number {
  for (let i = 0; i < buf.byteLength; i++) {
    if (buf[i] == 0) return i;
  }
  throw new Error("No sentinel byte");
}

describe("interpolated values in assignment position", () => {
  // An `=` that arrives via an interpolated template value is data, not shell
  // syntax. The value must remain a single inert command word instead of being
  // reinterpreted as an environment-variable assignment applied to the rest of
  // the command line.
  TestBuilder.command`${"FOO_INJECTED=1"} echo hi`
    .exitCode(1)
    .stderr("bun: command not found: FOO_INJECTED=1\n")
    .runAsTest("interpolated word containing equals stays a single command word");

  // The assignment-shaped value must not land in a spawned child's environment
  // with the following word promoted to the command name.
  TestBuilder.command`${"SHELL_TEST_INJECTED=evil"} ${BUN} -e ${"console.log(process.env.SHELL_TEST_INJECTED)"}`
    .exitCode(1)
    .stderr("bun: command not found: SHELL_TEST_INJECTED=evil\n")
    .runAsTest("interpolated word containing equals is not exported to the child environment");

  // Legitimate uses keep working: a literal `=` in the template source still
  // creates an assignment even when its value is interpolated, and an
  // interpolated `=` in argument position passes through verbatim.
  TestBuilder.command`FOO=${"bar"} ${BUN} -e ${"console.log(process.env.FOO)"}`
    .stdout("bar\n")
    .runAsTest("literal assignment with interpolated value still works");
  TestBuilder.command`echo ${"a=b"}`
    .stdout("a=b\n")
    .runAsTest("interpolated equals in argument position passes through");
});

describe("interpolated values in reserved-word position", () => {
  TestBuilder.command`if true; then ${"if"} BUNISBAD; echo A; fi`
    .stdout("A\n")
    .stderr("bun: command not found: if\n")
    .runAsTest("interpolated if stays a single command word");

  TestBuilder.command`if echo A; ${"then"} echo B; then echo C; fi`
    .stdout("A\n")
    .stderr("bun: command not found: then\n")
    .runAsTest("interpolated then stays a single command word");

  TestBuilder.command`if BUNISBAD; then echo A; ${"elif"} true; then echo B; fi`
    .stdout("")
    .stderr("bun: command not found: BUNISBAD\n")
    .runAsTest("interpolated elif stays a single command word");

  TestBuilder.command`if BUNISBAD; then echo A; elif BUNISBAD2; then echo B; ${"else"} echo C; fi`
    .stdout("")
    .stderr("bun: command not found: BUNISBAD\nbun: command not found: BUNISBAD2\n")
    .runAsTest("interpolated else stays a single command word");

  TestBuilder.command`if BUNISBAD; then echo A; ${"fi"}; echo B; fi`
    .stdout("")
    .stderr("bun: command not found: BUNISBAD\n")
    .runAsTest("interpolated fi stays a single command word");

  TestBuilder.command`if BUNISBAD; then echo not true; ${"else"} echo unreachable; fi`
    .stdout("")
    .stderr("bun: command not found: BUNISBAD\n")
    .runAsTest("interpolated else inside a then body stays a plain word");

  TestBuilder.command`if BUNISBAD; then echo A; ${"fi"}; echo B; fi; echo ${"if"} ${"then"} ${"elif"} ${"else"} ${"fi"}`
    .stdout("if then elif else fi\n")
    .stderr("bun: command not found: BUNISBAD\n")
    .runAsTest("interpolated reserved words in argument position pass through");

  TestBuilder.command`${"for"} i in a; echo B`
    .stdout("B\n")
    .stderr("bun: command not found: for\n")
    .runAsTest("interpolated for stays a single command word");

  TestBuilder.command`${"while"} BUNISBAD; echo B; ${"until"} BUNISBAD; echo C`
    .stdout("B\nC\n")
    .stderr("bun: command not found: while\nbun: command not found: until\n")
    .runAsTest("interpolated while and until stay single command words");

  TestBuilder.command`for i ${"in"} a; do echo $i; done`
    .error('Expected "in" after "for i" but got: in')
    .runAsTest("interpolated in does not start the word list");

  TestBuilder.command`for i in a; ${"do"} echo $i; done`
    .error('Expected "do" but got: do')
    .runAsTest("interpolated do does not start the body");

  TestBuilder.command`for i in a b; do echo $i; ${"done"}; done`
    .stdout("a\nb\n")
    .stderr("bun: command not found: done\nbun: command not found: done\n")
    .exitCode(1)
    .runAsTest("interpolated done stays a single command word");

  TestBuilder.command`for i in ${"for"} ${"in"} ${"do"} ${"done"}; do echo $i; done`
    .stdout("for\nin\ndo\ndone\n")
    .runAsTest("interpolated loop words in the word list pass through");
});

test("redirect target buffer stays attached while a builtin command is running", async () => {
  // A builtin with `> ${buf}` caches the buffer's raw pointer and length for
  // the whole (asynchronous) lifetime of the command. The backing store must
  // stay alive and attached until the command finishes so the output lands in
  // memory the caller can still see.
  //
  // `ls` is used (rather than `cat`) because `cat` is in the
  // DISABLED_ON_POSIX list and delegates to the system binary on Linux/macOS,
  // which never takes the builtin ArrayBuffer redirect path. `ls` is a real
  // builtin on every platform and always suspends on a thread-pool task, so
  // the command is guaranteed to still be in flight when the detach is
  // attempted below.
  using dir = tempDir("shell-redirect-pin", { "pin.txt": "x" });
  const buffer = new Uint8Array(new ArrayBuffer(1 << 16));
  const promise = $`ls ${String(dir)} > ${buffer}`.env(bunEnv).nothrow();
  // Calling .then() starts the interpreter synchronously, so the redirect slot
  // now holds the buffer while the directory-listing task is still pending.
  const running = promise.then(o => o);

  // Attempting to detach the redirect target while the command is in flight
  // must leave the buffer attached (refusing the detach by throwing is also
  // acceptable).
  try {
    buffer.buffer.transfer();
  } catch {}
  expect(buffer.buffer.detached).toBe(false);

  await running;
  expect(stringifyBuffer(buffer)).toEqual("pin.txt\n");
});

test.skipIf(isWindows)(
  "output redirect buffer for an external command is detachable as soon as the command settles",
  async () => {
    // `> ${buf}` for an external command is pinned until the child's stdout
    // reaches EOF. Here `sh` prints and exits at once while a background
    // grandchild inherits the stdout pipe and holds it open until the gated
    // fetch below is answered. The process exit and the stderr EOF are then
    // processed long before the stdout EOF, so the stdout reader is the
    // callback that settles the promise. The code after `await` must already
    // see the buffer unpinned: a `transfer()` detaches it instead of copying.
    const buffer = new Uint8Array(new ArrayBuffer(1 << 16));
    const gate = Promise.withResolvers<void>();
    const grandchildStarted = Promise.withResolvers<void>();
    await using server = Bun.serve({
      port: 0,
      async fetch() {
        grandchildStarted.resolve();
        await gate.promise;
        return new Response("ok");
      },
    });
    const grandchildCode = `await fetch(${JSON.stringify(String(server.url))})`;
    const promise = $`sh -c ${'"$0" -e "$1" 2>/dev/null & echo hi'} ${BUN} ${grandchildCode} > ${buffer}`
      .env(bunEnv)
      .nothrow();
    const running = promise.then(o => o);
    // By the time the request arrives, `sh` has exited and the grandchild is
    // the only holder of the stdout pipe. If the command settles first, the
    // grandchild never held it: fail with the shell's output instead of
    // waiting on the gate until the test times out.
    await Promise.race([
      grandchildStarted.promise,
      running.then(r => {
        throw new Error(`command settled before the grandchild connected (exit ${r.exitCode}): ${r.stderr}`);
      }),
    ]);

    // The grandchild still holds stdout, so the buffer is pinned: a detach
    // attempt copies instead (or throws).
    try {
      buffer.buffer.transfer();
    } catch {}
    const detachedWhileOpen = buffer.buffer.detached;
    gate.resolve();
    expect(detachedWhileOpen).toBe(false);

    const result = await running;
    expect(stringifyBuffer(buffer)).toEqual("hi\n");

    buffer.buffer.transfer();
    expect(buffer.buffer.detached).toBe(true);
    expect(result.exitCode).toBe(0);
  },
);

test("a builtin stops writing to a redirect target that was resized to 0", async () => {
  const ab = new ArrayBuffer(1 << 20, { maxByteLength: 1 << 21 });
  const buffer = new Uint8Array(ab);
  // .then() starts the interpreter. `yes` writes its first batch and queues the next one.
  const running = $`yes > ${buffer}`
    .env(bunEnv)
    .quiet()
    .nothrow()
    .then(o => o);
  await Promise.resolve();
  ab.resize(0);

  const result = await running;
  expect(result.stderr.toString()).toBe("yes: ENOSPC\n");
  expect(result.exitCode).toBe(1);
});

describe.each(["> ", "2>&1 "])("an external command with a `%s${buf}` redirect", redirect => {
  test.skipIf(isWindows)("drops the output that arrives after the target was resized to 0", async () => {
    const ab = new ArrayBuffer(1 << 20, { maxByteLength: 1 << 21 });
    const buffer = new Uint8Array(ab);
    const gate = Promise.withResolvers<void>();
    const childWaiting = Promise.withResolvers<void>();
    await using server = Bun.serve({
      port: 0,
      async fetch() {
        childWaiting.resolve();
        await gate.promise;
        return new Response("ok");
      },
    });
    // The second write waits for the fetch, so it arrives after the resize.
    const childCode = `
      const chunk = Buffer.alloc(1 << 16, 0x41);
      process.stdout.write(chunk);
      await fetch(${JSON.stringify(String(server.url))});
      process.stdout.write(chunk);
    `;
    const running = $`${BUN} -e ${childCode} ${{ raw: redirect }}${buffer}`
      .env(bunEnv)
      .quiet()
      .nothrow()
      .then(o => o);

    await Promise.race([
      childWaiting.promise,
      running.then(r => {
        throw new Error(`command settled before the child connected (exit ${r.exitCode}): ${r.stderr}`);
      }),
    ]);
    ab.resize(0);
    gate.resolve();

    const result = await running;
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });
});

test("a builtin stops writing to a redirect target whose WebAssembly.Memory grew", async () => {
  // Without fast memory, grow() moves the block. Without the Gigacage, the old block is unmapped.
  const child = `
    const mem = new WebAssembly.Memory({ initial: 128, maximum: 132 });
    const target = new Uint8Array(mem.buffer);
    const running = Bun.$\`yes > \${target}\`.quiet().nothrow().then(o => o);
    await Promise.resolve();
    const wroteBeforeGrow = target[0] === 0x79 && target[1] === 0x0a;
    mem.grow(4);
    const result = await running;
    console.log(JSON.stringify({ wroteBeforeGrow, exitCode: result.exitCode, stderr: result.stderr.toString() }));
  `;
  await using proc = Bun.spawn({
    cmd: [BUN, "-e", child],
    env: { ...bunEnv, BUN_JSC_useWasmFastMemory: "0", Malloc: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect({ stdout: stdout.trim(), stderr }).toEqual({
    stdout: JSON.stringify({ wroteBeforeGrow: true, exitCode: 1, stderr: "yes: ENOSPC\n" }),
    stderr: "",
  });
  expect(exitCode).toBe(0);
});

test("stdin redirect from a Uint8Array sends the bytes captured when the command starts", async () => {
  // `< ${buf}` snapshots the buffer's contents when the command starts and
  // streams them to the child's stdin across multiple event-loop turns.
  // Mutating or detaching the source buffer after the command has started
  // must not change what the child receives.
  const SIZE = 4 * 1024 * 1024;
  const input = new Uint8Array(SIZE).fill(0x41); // "A"
  const childCode = `
    const bytes = new Uint8Array(await Bun.stdin.arrayBuffer());
    let a = 0;
    let other = 0;
    for (const byte of bytes) {
      if (byte === 0x41) a++;
      else other++;
    }
    console.log(JSON.stringify({ total: bytes.length, a, other }));
  `;

  const promise = $`${BUN} -e ${childCode} < ${input}`.env(bunEnv).nothrow();
  // Calling .then() starts the interpreter synchronously, so the stdin
  // redirect has captured the buffer's contents while the child process is
  // still starting up and has read at most a pipe-buffer's worth of data.
  const running = promise.then(o => o);

  // Overwrite every byte of the source buffer, then detach it. Neither may
  // affect the bytes delivered to the child.
  input.fill(0x42); // "B"
  try {
    input.buffer.transfer();
  } catch {}

  const result = await running;
  expect(JSON.parse(result.stdout.toString())).toEqual({ total: SIZE, a: SIZE, other: 0 });
  expect(result.exitCode).toBe(0);
}, 60_000);

describe("stdin redirect from a zero-length buffer delivers EOF to the spawned command", () => {
  // A spawned command reading stdin (cat) must see EOF when the redirect
  // source is an empty ArrayBuffer/TypedArray, same as an empty Blob.
  const cases: Array<[string, ArrayBufferLike | ArrayBufferView | Blob]> = [
    ["ArrayBuffer(0)", new ArrayBuffer(0)],
    ["Uint8Array(0)", new Uint8Array(0)],
    ["Buffer.alloc(0)", Buffer.alloc(0)],
    ["DataView(0)", new DataView(new ArrayBuffer(0))],
    ["SharedArrayBuffer(0)", new SharedArrayBuffer(0)],
    ["Uint8Array(64).subarray(3, 3)", new Uint8Array(64).subarray(3, 3)],
    ["Blob([])", new Blob([])],
  ];
  test.concurrent.each(cases)("%s", async (_name, input) => {
    const result = await $`${BUN} -e ${"process.stdout.write(await Bun.stdin.text())"} < ${input}`
      .env(bunEnv)
      .nothrow();
    expect({
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      exitCode: result.exitCode,
    }).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  });
});

describe.skipIf(isWindows)("stdin redirect whose pipe outlives the command's process", () => {
  // `< ${input}` is pumped into the child over a pipe. A command finishes once
  // its exit code and the stdin, stdout and stderr closes are all in, and the
  // four arrive as separate event-loop callbacks. Here the child hands its
  // stdin to a background `sleep` and exits without reading the redirect,
  // which is bigger than the pipe buffer: the exit and the stdout/stderr EOFs
  // are processed first, and the pending stdin write only fails once `sleep`
  // lets go of the pipe. That stdin close is what has to finish the command.
  // Without it the promise never settles.
  const SIZE = 1 << 20;
  const script = "exec 3<&0; sleep 1 <&3 >/dev/null 2>&1 & echo out; echo err >&2; exit 3";
  const redirects: Array<[string, () => Buffer | Blob]> = [
    ["Buffer", () => Buffer.alloc(SIZE, "a")],
    ["Blob", () => new Blob([Buffer.alloc(SIZE, "a")])],
  ];

  test.concurrent.each(redirects)("%s", async (_name, input) => {
    const r = await $`sh -c ${script} < ${input()}`.quiet().nothrow();
    expect({ stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode }).toEqual({
      stdout: "out\n",
      stderr: "err\n",
      exitCode: 3,
    });
  });

  test.concurrent("inside a pipeline", async () => {
    const r = await $`sh -c ${script} < ${Buffer.alloc(SIZE, "a")} | cat`.quiet().nothrow();
    expect({ stdout: r.stdout.toString(), stderr: r.stderr.toString(), exitCode: r.exitCode }).toEqual({
      stdout: "out\n",
      stderr: "err\n",
      exitCode: 0,
    });
  });
});

test("output redirect buffer for an external command stays attached until the command finishes", async () => {
  // `> ${buf}` for an external (non-builtin) command stores the buffer and
  // copies the child's stdout into it as chunks arrive across event-loop
  // turns. The backing store must therefore stay attached for the whole
  // duration of the command so those writes land in memory the caller still
  // owns. (The builtin equivalent of this test is directly above; this one
  // spawns a real subprocess so it goes through the subprocess output path.)
  const buffer = new Uint8Array(new ArrayBuffer(1 << 16));
  using dir = tempDir("redirect-buffer-external", {});
  const childCode = `
    while (!require("fs").existsSync("go")) Bun.sleepSync(1);
    console.log("external-redirect-output");
  `;
  const promise = $`${BUN} -e ${childCode} > ${buffer}`.cwd(String(dir)).env(bunEnv).nothrow();
  // Calling .then() starts the interpreter synchronously, so the redirect
  // slot already holds the buffer while the child process is still running.
  const running = promise.then(o => o);

  // Attempting to detach the redirect target while the command is in flight
  // must leave the buffer attached (refusing the detach by throwing is also
  // acceptable).
  try {
    buffer.buffer.transfer();
  } catch {}
  await Bun.write(join(String(dir), "go"), "");
  expect(buffer.buffer.detached).toBe(false);

  const result = await running;
  expect(stringifyBuffer(buffer)).toEqual("external-redirect-output\n");
  expect(result.exitCode).toBe(0);
});

test("cd treats interpolated arguments starting with tilde or dash as literal directory names", async () => {
  // A value that arrives via template interpolation is data, not shell
  // syntax: `cd ${value}` must change into the directory literally named by
  // the value, even when it begins with `~` or `-`, instead of being
  // reinterpreted as "go to $HOME" or "go to the previous directory".
  using dir = tempDir("cd-literal-arg", {
    "~": { "marker.txt": "tilde-dir\n" },
    "-p": { "marker.txt": "dash-dir\n" },
  });
  const cwd = String(dir).replaceAll("\\", "/");

  // Interpolated value beginning with `~` is a literal relative path.
  {
    const { stdout, stderr, exitCode } = await $`cd ${"~"} && cat marker.txt`.cwd(cwd).quiet().nothrow();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("tilde-dir\n");
    expect(exitCode).toBe(0);
  }

  // Interpolated value beginning with `-` is a literal relative path.
  {
    const { stdout, stderr, exitCode } = await $`cd ${"-p"} && cat marker.txt`.cwd(cwd).quiet().nothrow();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("dash-dir\n");
    expect(exitCode).toBe(0);
  }

  // A nonexistent interpolated target reports an error naming that exact
  // value rather than silently changing to some other directory.
  {
    const { stdout, stderr, exitCode } = await $`cd ${"~does-not-exist"} && cat marker.txt`.cwd(cwd).quiet().nothrow();
    expect(stderr.toString()).toContain("~does-not-exist");
    expect(stdout.toString()).toBe("");
    expect(exitCode).toBe(1);
  }
});

test.each([
  ["ASCII", "a\0b"],
  ["Latin-1", "caf\xe9\0b"],
  ["UTF-16", "\u4e2d\0b"],
])(".cwd() and .env() reject a %s string with a NUL byte", (_, value) => {
  const error = (name: string) => ({
    code: "ERR_INVALID_ARG_VALUE",
    message: `The shell ${name} must be a string without null bytes. Received ${JSON.stringify(value)}`,
  });
  expect(() => $`true`.cwd(value)).toThrow(error("cwd"));
  expect(() => $`true`.env({ [value]: "1" })).toThrow(error("env key"));
  expect(() => $`true`.env({ X: value })).toThrow(error("env value"));
  expect(() => new $.Shell().cwd(value)`true`).toThrow(error("cwd"));
});

test(".env() rejects a NUL byte at any offset in an ASCII string and copies clean strings unchanged", async () => {
  const env: Record<string, string> = { LATIN1: "caf\xe9", UTF16: "\u4e2d", EMPTY: "" };
  const error = expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" });
  for (const length of [1, 7, 8, 9, 17, 33, 129, 200]) {
    const clean = Buffer.alloc(length, "\x01a~\x7f").latin1Slice();
    env["V" + length] = clean;
    for (const at of length > 33 ? [0, 64, length - 9, length - 1] : Array(length).keys()) {
      const value = clean.slice(0, at) + "\0" + clean.slice(at + 1);
      expect(() => $`true`.env({ X: value })).toThrow(error);
      expect(() => $`true`.env({ [value]: "1" })).toThrow(error);
    }
  }
  const raw = `echo "[$${Object.keys(env).join("][$")}]"`;
  expect(await $`${{ raw }}`.env(env).text()).toBe(`[${Object.values(env).join("][")}]\n`);
});

describe("literal digits after an interpolated value", () => {
  TestBuilder.command`echo ${"a b"}0`
    .stdout("a b0\n")
    .runAsTest("a literal digit after an interpolated string is preserved");

  TestBuilder.command`echo ${5}0`.stdout("50\n").runAsTest("a literal digit after an interpolated number is preserved");

  TestBuilder.command`echo ${"a b"}1 ${"c d"}`
    .stdout("a b1 c d\n")
    .runAsTest("each interpolated value keeps its own slot when followed by a literal digit");
});

test.skipIf(isWindows)("external command resolution uses the PATH from the shell environment", async () => {
  using dir = tempDir("shell-argv0-path", {
    "onlyintool": "#!/bin/sh\necho from-onlyintool\n",
  });
  chmodSync(join(String(dir), "onlyintool"), 0o755);
  const toolDir = String(dir).replaceAll("\\", "/");

  {
    const { stdout, stderr, exitCode } = await $`onlyintool`
      .env({ ...bunEnv, PATH: toolDir })
      .quiet()
      .nothrow();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("from-onlyintool\n");
    expect(exitCode).toBe(0);
  }

  {
    const { stdout, stderr, exitCode } = await $`PATH=${toolDir} onlyintool`.quiet().nothrow();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("from-onlyintool\n");
    expect(exitCode).toBe(0);
  }

  {
    const { stdout, stderr, exitCode } = await $`export PATH=${toolDir}; onlyintool`.quiet().nothrow();
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("from-onlyintool\n");
    expect(exitCode).toBe(0);
  }
});

// On Windows the variable is usually spelled `Path`.
describe.each(isWindows ? ["PATH", "Path"] : ["PATH"])("with an inherited %s", inherited => {
  const { PATH, Path, ...rest } = bunEnv as Record<string, string>;
  const env = { ...rest, [inherited]: process.env.PATH! };
  const scripts = [
    "PATH=$VALUE; onlyintool",
    "PATH=$VALUE onlyintool",
    "export PATH=$VALUE; onlyintool",
    ...(isWindows ? ["path=$VALUE onlyintool"] : []),
  ];
  test.concurrent.each(scripts.flatMap(script => [["$", script] as const, ["bun exec", script] as const]))(
    "commands are looked up where PATH says: %s %s",
    async (api, script) => {
      using dir = tempDir(
        "shell-assigned-path",
        isWindows
          ? { "onlyintool.cmd": "@echo from-onlyintool\r\n" }
          : { "onlyintool": "#!/bin/sh\necho from-onlyintool\n" },
      );
      if (!isWindows) chmodSync(join(String(dir), "onlyintool"), 0o755);
      // A .cmd file is run by cmd.exe, which the rest of PATH has.
      const VALUE = isWindows ? `${dir};${process.env.PATH}` : String(dir);
      const command = api === "$" ? { raw: script } : { raw: `${$.escape(BUN)} exec ${$.escape(script)}` };
      const { stdout, stderr, exitCode } = await $`${command}`
        .env({ ...env, VALUE })
        .quiet()
        .nothrow();
      expect({ stdout: stdout.toString().trim(), stderr: stderr.toString(), exitCode }).toEqual({
        stdout: "from-onlyintool",
        stderr: "",
        exitCode: 0,
      });
    },
  );

  test.each(["", "export PATH;", "export PATH=$VALUE;"])("a variable named path is not PATH: %s", async raw => {
    const print = { raw: `${$.escape(basename(BUN))} -p 'process.env.PATH.includes("not-a-folder")'` };
    const VALUE = dirname(BUN);
    const { stdout, stderr, exitCode } = await $`path=not-a-folder; ${{ raw }} echo $path; ${print}`
      .env({ ...env, [inherited]: VALUE, VALUE })
      .quiet()
      .nothrow();
    expect({ stdout: stdout.toString().split(/\r?\n/), stderr: stderr.toString(), exitCode }).toEqual({
      stdout: ["not-a-folder", "false", ""],
      stderr: "",
      exitCode: 0,
    });
  });
});

test.if(isWindows)("an operand that starts with // is on the drive of the shell's cwd", async () => {
  using dir = tempDir("shell-rooted-operand", { "in.txt": "content\n" });
  const rooted = "/" + String(dir).slice("C:".length).replaceAll("\\", "/") + "/in.txt";
  expect(await $`cat ${rooted}`.cwd(String(dir)).text()).toBe("content\n");
});

test.if(isWindows)("cd does not follow a name that is relative to a drive", async () => {
  using dir = tempDir("shell-cd-drive-relative", { "a/.keep": "" });
  const { exitCode } = await $`cd ${String(dir).slice(0, "C:".length) + ".."}`
    .cwd(join(String(dir), "a"))
    .nothrow()
    .quiet();
  expect(exitCode).toBe(1);
});

// Windows joins each file operand onto the shell's cwd in one path buffer. POSIX passes operands to the *at() syscalls.
test.if(isWindows)("operands longer than the path buffer fail with ENAMETOOLONG", async () => {
  using dir = tempDir("shell-long-operand", { "in.txt": "content\n" });
  const script = `
    import { $ } from "bun";
    $.nothrow();
    $.cwd(process.env.SHELL_CWD);
    const long = Buffer.alloc(100_000, "a").toString();
    // Too long as written, but normalizes to a short name inside the cwd.
    const collapsing = Buffer.alloc(100_000, "a/../").toString();
    const show = buf => buf.toString().replaceAll(long, "<long>").replaceAll(collapsing, "<collapsing>");
    const run = async promise => {
      const { exitCode, stdout, stderr } = await promise.quiet();
      return { exitCode, stdout: show(stdout), stderr: show(stderr) };
    };
    console.log(
      JSON.stringify({
        cat: await run($\`cat \${long}\`),
        redirect: await run($\`echo hi > \${long}\`),
        isFile: await run($\`[[ -f \${long} ]]\`),
        rootedCat: await run($\`cat \${"/" + long}\`),
        rootedLs: await run($\`ls \${"/" + long}\`),
        rootedMvTarget: await run($\`mv in.txt \${"/" + long}\`),
        rootedRedirect: await run($\`echo hi > \${"/" + long}\`),
        rootedIsDir: await run($\`[[ -d \${"/" + long} ]]\`),
        collapsingCat: await run($\`cat \${collapsing + "in.txt"}\`),
        collapsingIsFile: await run($\`[[ -f \${collapsing + "in.txt"} ]]\`),
        collapsingRedirect: await run($\`echo hi > \${collapsing + "out.txt"}\`),
      }),
    );
  `;
  await using proc = Bun.spawn({
    cmd: [bunExe(), "-e", script],
    env: { ...bunEnv, SHELL_CWD: String(dir) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  expect(stderr).toBe("");
  const failed = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
  const succeeded = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
  expect(JSON.parse(stdout)).toEqual({
    cat: failed("cat: <long>: File name too long\n"),
    redirect: failed("bun: File name too long: <long>"),
    isFile: failed(""),
    rootedCat: failed("cat: /<long>: File name too long\n"),
    rootedLs: failed("ls: /<long>: File name too long\n"),
    rootedMvTarget: failed("mv: /<long>: File name too long\n"),
    rootedRedirect: failed("bun: File name too long: /<long>"),
    rootedIsDir: failed(""),
    collapsingCat: succeeded("content\n"),
    collapsingIsFile: succeeded(""),
    collapsingRedirect: succeeded(""),
  });
  expect(await Bun.file(join(String(dir), "in.txt")).text()).toBe("content\n");
  expect(await Bun.file(join(String(dir), "out.txt")).text()).toBe("hi\n");
  expect(exitCode).toBe(0);
});

describe.concurrent("builtin errors", () => {
  async function run(script: string, files = {}) {
    using dir = tempDir("builtin-errors", files);
    await using proc = Bun.spawn({
      cmd: [BUN, "-e", script],
      env: { ...bunEnv, BUN_ENABLE_EXPERIMENTAL_SHELL_BUILTINS: "1" },
      cwd: String(dir),
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { seen: JSON.parse(stdout || "null"), stderr, exitCode };
  }

  test("a bad option gets the same message captured and on a file descriptor", async () => {
    // Several messages name the wrong flag. They are pinned, not endorsed.
    const unsupported = "unsupported option, please open a GitHub issue -- ";
    const messages = {
      "cat -": "cat: illegal option -- -\n",
      "cat -zq": "cat: illegal option -- q\n",
      "cat -n f": `cat: ${unsupported}-n\n`,
      "cp -zq a b": "cp: illegal option -- zq\n",
      "cp -f a b": `cp: ${unsupported}-f\n`,
      "cp -p a b": `cp: ${unsupported}-P\n`,
      "ls -a@": "ls: illegal option -- a\n",
      "mkdir -pzq a": "mkdir: illegal option -- q\n",
      "mkdir -pm 1 a": `mkdir: ${unsupported}-m \n`,
      "mkdir --mode": `mkdir: ${unsupported}--mode\n`,
      "rm -fz a": "rm: illegal option -- fz\n",
      "rm -- a": "rm: illegal option -- -\n",
      "rm -fi a": 'rm: "-i" is not supported yet',
      "rm -if": "usage: rm [-f | -i] [-dIPRrvWx] file ...\n       unlink [--] file\n",
      "touch -z": "touch: illegal option -- \n",
      "touch -a f": `touch: ${unsupported}-a\n`,
      "touch --time": `touch: ${unsupported}--reference=FILE\n`,
    };
    const script = `
      const seen = {};
      for (const raw of ${JSON.stringify(Object.keys(messages))}) {
        const captured = await Bun.$\`\${{ raw }}\`.quiet().nothrow();
        const toFile = await Bun.$\`\${{ raw }} 2> err\`.quiet().nothrow();
        seen[raw] = {
          captured: { message: captured.stderr.toString(), exitCode: captured.exitCode },
          toFile: { message: await Bun.file("err").text(), exitCode: toFile.exitCode },
        };
      }
      console.log(JSON.stringify(seen));
    `;
    const expected = {};
    for (const [raw, message] of Object.entries(messages)) {
      expected[raw] = { captured: { message, exitCode: 1 }, toFile: { message, exitCode: 1 } };
    }
    expect(await run(script)).toEqual({ seen: expected, stderr: "", exitCode: 0 });
  });

  test.if(isLinux)("exit code when the output cannot be written", async () => {
    const ENOSPC = 28;
    // These two are pinned, not endorsed.
    const negatedENOSPC = 2 ** 16 - ENOSPC;
    const ignored = 0;
    const expected = {
      "echo hi > /dev/full": negatedENOSPC,
      "which > /dev/full": negatedENOSPC,
      "which nope > /dev/full": negatedENOSPC,
      "echo hi | cat > /dev/full": ENOSPC,
      "cat nope 2> /dev/full": ENOSPC,
      "rm -z a 2> /dev/full": ENOSPC,
      "pwd > /dev/full": 1,
      "export > /dev/full": 1,
      "basename a/b > /dev/full": 1,
      "dirname a/b > /dev/full": 1,
      "seq 3 > /dev/full": 1,
      "yes > /dev/full": 1,
      "cd nope 2> /dev/full": 1,
      "exit a 2> /dev/full": 1,
      "touch -z 2> /dev/full": 1,
      "mv nope new 2> /dev/full": 1,
      "rm nope 2> /dev/full": 1,
      "ls > /dev/full": ignored,
      "mkdir -v new > /dev/full": ignored,
      "cp -v file copy > /dev/full": ignored,
      "rm -v file > /dev/full": ignored,
    };
    const script = `
      const seen = {};
      for (const raw of ${JSON.stringify(Object.keys(expected))}) {
        seen[raw] = (await Bun.$\`\${{ raw }}\`.quiet().nothrow()).exitCode;
      }
      console.log(JSON.stringify(seen));
    `;
    expect(await run(script, { file: "x" })).toEqual({ seen: expected, stderr: "", exitCode: 0 });
  });
});
