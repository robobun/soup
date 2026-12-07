import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync } from "fs";
import { bunEnv, bunExe, isWindows, tempDir, tmpdirSync } from "harness";
import { join } from "path";

describe.concurrent("run-shell", () => {
  test("running a shell script works", async () => {
    const dir = tmpdirSync();
    mkdirSync(dir, { recursive: true });
    await Bun.write(join(dir, "something.sh"), "echo wah");
    await using proc = Bun.spawn({
      cmd: [bunExe(), join(dir, "something.sh")],
      cwd: dir,
      env: bunEnv,
      stderr: "pipe",
      stdout: "pipe",
    });
    const stdout = await proc.stdout.text();
    const stderr = await proc.stderr.text();
    console.log(stderr);
    expect(stdout).toEqual("wah\n");
  });

  test("invalid syntax reports the error correctly", async () => {
    const dir = tmpdirSync("bun-shell-test-error");
    mkdirSync(dir, { recursive: true });
    const shellScript = `-h)
  echo "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`;
    await Bun.write(join(dir, "scripts", "script.sh"), shellScript);
    await using proc = Bun.spawn({
      cmd: [bunExe(), join(dir, "scripts", "script.sh")],
      cwd: dir,
      env: bunEnv,
      stderr: "pipe",
      stdout: "pipe",
    });
    const stderr = await proc.stderr.text();
    expect(stderr).toBe("error: Failed to run script.sh: Unexpected ')'\n");
  });

  // Each script has a complete command in front of the open quote. Nothing of the script runs.
  test.each([
    {
      name: "a shell file",
      files: { "script.sh": `touch MARKER\necho "start` },
      args: ["script.sh"],
      expectedStderr: "error: Failed to run script.sh: Unclosed double quote\n",
    },
    {
      name: "a package.json script run by the Bun shell",
      files: {
        "package.json": JSON.stringify({
          name: "unclosed-quote",
          scripts: { apostrophe: "touch MARKER && echo it's done" },
        }),
      },
      args: ["run", "--shell=bun", "apostrophe"],
      expectedStderr:
        "$ touch MARKER && echo it's done\n" + "error: Failed to run script apostrophe: Unclosed single quote\n",
    },
  ])("$name that ends inside an open quote is refused", async ({ files, args, expectedStderr }) => {
    using dir = tempDir("run-shell-unclosed-quote", files);
    await using proc = Bun.spawn({
      cmd: [bunExe(), ...args],
      cwd: String(dir),
      env: bunEnv,
      stderr: "pipe",
      stdout: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect({ stdout, stderr, ran: existsSync(join(String(dir), "MARKER")), exitCode }).toEqual({
      stdout: "",
      stderr: expectedStderr,
      ran: false,
      exitCode: 1,
    });
  });

  // On Windows these commands have no POSIX shell and no `--shell` switch: they run the script
  // as `bun exec --no-env-file <script>`, which exits 1. On every other platform `sh` refuses
  // the same script and exits 2.
  const refusalExitCode = isWindows ? 1 : 2;
  test.each([
    {
      name: "bun run --filter",
      files: {
        dep0: {
          "package.json": JSON.stringify({
            name: "dep0",
            scripts: { apostrophe: "touch MARKER && echo it's done" },
          }),
        },
      },
      args: ["run", "--filter", "*", "apostrophe"],
      marker: join("dep0", "MARKER"),
      expected: `dep0 apostrophe: Exited with code ${refusalExitCode}`,
    },
    {
      name: "bun install (root lifecycle script)",
      files: {
        "package.json": JSON.stringify({
          name: "unclosed-quote",
          version: "1.0.0",
          scripts: { postinstall: "touch MARKER && echo it's done" },
        }),
      },
      args: ["install"],
      marker: "MARKER",
      expected: `error: postinstall script from "unclosed-quote" exited with ${refusalExitCode}`,
    },
  ])("$name fails on a script that ends inside an open quote", async ({ files, args, marker, expected }) => {
    using dir = tempDir("run-shell-unclosed-quote", files);
    await using proc = Bun.spawn({
      cmd: [bunExe(), ...args],
      cwd: String(dir),
      env: { ...bunEnv, BUN_INSTALL_CACHE_DIR: join(String(dir), ".bun-cache") },
      stderr: "pipe",
      stdout: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    const output = stdout + stderr;
    if (isWindows) expect(output).toContain("Unclosed single quote");
    expect(output).toContain(expected);
    expect({ ran: existsSync(join(String(dir), marker)), exitCode }).toEqual({ ran: false, exitCode: refusalExitCode });
  });

  // The Bun shell refuses a script that ends inside an open quote, so the quotes that `bun run`
  // puts around a pass-through argument must always pair.
  test("pass-through arguments that contain a quote or end in a backslash reach a Bun shell script", async () => {
    using dir = tempDir("run-shell-passthrough", {
      "package.json": JSON.stringify({ name: "passthrough", scripts: { args: "bun args.js" } }),
      "args.js": "console.log(JSON.stringify(process.argv.slice(2)));",
    });
    const passthrough = [".\\dist\\", "it's", 'a"b'];
    await using proc = Bun.spawn({
      cmd: [bunExe(), "run", "--shell=bun", "args", ...passthrough],
      cwd: String(dir),
      env: bunEnv,
      stderr: "pipe",
      stdout: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect({ stdout, stderr, exitCode }).toEqual({
      stdout: JSON.stringify(passthrough) + "\n",
      stderr: String.raw`$ bun args.js ".\\dist\\" "it's" "a\"b"` + "\n",
      exitCode: 0,
    });
  });

  test("arithmetic in a shell script, with its arguments", async () => {
    using dir = tempDir("run-shell-arith", {
      "count.sh": [
        "i=0",
        "while [[ $i -lt $1 ]]; do",
        "  i=$((i + 1))",
        "done",
        "echo $i $(($1 * $2)) $((total = $1 + $2)) $total",
        "x=$((1 / 0))",
        'echo "x=$x"',
        "",
      ].join("\n"),
    });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "count.sh", "3", "4"],
      cwd: String(dir),
      env: bunEnv,
      stderr: "pipe",
      stdout: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect({ stdout, stderr, exitCode }).toEqual({
      stdout: "3 12 7 7\nx=\n",
      stderr: 'bun: 1 / 0: division by 0 (error token is "0")\n',
      exitCode: 0,
    });
  });

  async function runShell(cwd: string, cmd: string[], env: Record<string, string> = {}) {
    await using proc = Bun.spawn({
      cmd: [bunExe(), ...cmd],
      cwd,
      env: { ...bunEnv, ...env },
      stderr: "pipe",
      stdout: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { stdout, stderr, exitCode };
  }

  for (const cmd of [["run", "./deploy.sh"], ["./deploy.sh"]]) {
    test(`parameter expansion in a shell script: bun ${cmd.join(" ")}`, async () => {
      using dir = tempDir("run-shell-param", {
        "deploy.sh": [
          'echo "hello ${SHELL_TEST_NAME:-world}"',
          "echo ${SHELL_TEST_COUNT:=3} $SHELL_TEST_COUNT",
          "FILE=archive.tar.gz",
          "PATH_LIKE=/usr/local/bin/bun",
          "echo ${#FILE} ${FILE%.*} ${FILE%%.*} ${FILE#*.} ${PATH_LIKE##*/} ${PATH_LIKE%/*}",
          "for item in ${SHELL_TEST_LIST:-a b c}; do",
          '  echo "item: $item"',
          "done",
          "echo ${SHELL_TEST_REQUIRED:?must be set}",
          "echo after",
          "",
        ].join("\n"),
      });
      const trims = "14 archive.tar archive tar.gz bun /usr/local/bin\n";
      // The script ends at the guard: the lines before it ran, the line after it did not.
      expect(await runShell(String(dir), cmd)).toEqual({
        stdout: `hello world\n3 3\n${trims}item: a\nitem: b\nitem: c\n`,
        stderr: "bun: SHELL_TEST_REQUIRED: must be set\n",
        exitCode: 1,
      });
      // A value is one item of the list: Bun's shell does not split it.
      const env = { SHELL_TEST_NAME: "bun", SHELL_TEST_COUNT: "7", SHELL_TEST_LIST: "x y", SHELL_TEST_REQUIRED: "yes" };
      expect(await runShell(String(dir), cmd, env)).toEqual({
        stdout: `hello bun\n7 7\n${trims}item: x y\nyes\nafter\n`,
        stderr: "",
        exitCode: 0,
      });
    });
  }

  test("the error of each form that fails, in a subshell that ends with it", async () => {
    using dir = tempDir("run-shell-param-errors", {
      "errors.sh": [
        "(echo ${SHELL_TEST_UNSET?}; echo not reached)",
        "(echo ${SHELL_TEST_UNSET:?}; echo not reached)",
        "(echo ${SHELL_TEST_UNSET:?set  it first}; echo not reached)",
        "(echo ${2:?}; echo not reached)",
        "(echo ${2:=two}; echo not reached)",
        "(echo ${SHELL_TEST_UNSET/a/b}; echo not reached)",
        "echo $1 done",
        "",
      ].join("\n"),
    });
    expect(await runShell(String(dir), ["errors.sh", "one"])).toEqual({
      stdout: "one done\n",
      stderr: [
        "bun: SHELL_TEST_UNSET: parameter not set",
        "bun: SHELL_TEST_UNSET: parameter null or not set",
        "bun: SHELL_TEST_UNSET: set  it first",
        "bun: 2: parameter null or not set",
        "bun: $2: cannot assign in this way",
        "bun: ${SHELL_TEST_UNSET/a/b}: bad substitution",
        "",
      ].join("\n"),
      exitCode: 0,
    });
  });

  test("nothing of a shell script with a ${ and no } runs", async () => {
    using dir = tempDir("run-shell-param-unclosed", {
      "unclosed.sh": "echo before\necho ${SHELL_TEST_UNSET:-a\necho after\n",
    });
    expect(await runShell(String(dir), ["unclosed.sh"])).toEqual({
      stdout: "",
      stderr: "error: Failed to run unclosed.sh: Unclosed parameter expansion\n",
      exitCode: 1,
    });
  });
});

// Why Bun's shell does not give what sh gives for a row of `paramRows`.
const SPLITS = "sh splits the value of a variable at blanks";
const GLOB = "sh expands a * in the word to the names of files";
const BRACES = "bash expands {a,b} before the form";
const QUOTE = "a ' in a form in double quotes is text, as in dash";
const WILDCARD = "in sh ? and [...] are wildcards, and so is a * that a variable gives";
const TILDE = "the home directory is put in front of a / that an expansion gives behind a ~";

// A script, what bash 5.2 prints for it and whether it succeeds (default: it does). Then, where Bun's shell
// differs: what it prints, whether it succeeds, and why. `./args.sh` prints each of its arguments in `<>`.
type ParamRow = [script: string, stdout: string, ok?: boolean, bun?: [stdout: string, ok: boolean, why: string]];
// prettier-ignore
const paramRows: ParamRow[] = [
  // Where an argument ends.
  ["./args.sh ${X:-a b} \"${X:-a b}\" ${X:-\"a b\"} ${X:-'a b'} \"${X:-'a b'}\" \"${X:-\"a  b\"}\" ${X:-a\\ b}", "<a><b><a b><a b><a b><'a b'><a  b><a b>\n"],
  ["./args.sh ${X:-} ${X:-}${X:-} ${X}", "\n"],
  ["./args.sh \"${X:-}\" ${X:-\"\"} ${X:-''} \"${X}\"", "<><><><>\n"],
  ["./args.sh ${X:-\"$Y\"} ${X:-\"$Y\" z} ${X:-\"$Y$Y\"}", "<><><z><>\n"],
  ["./args.sh ${X:-\"\" b} ${X:-a \"\" b} ${HOME:+name \"\"}", "<><b><a><><b><name><>\n"],
  ["./args.sh pre${X:-a b}post pre${X:- a }post pre${X:-}post pre\"${X:-a b}\"post", "<prea><bpost><pre><a><post><prepost><prea bpost>\n"],
  ["./args.sh ${X:-  a   b  } ${X:-\ttab\tsep} ${X:-a\nb} \"${X:-a\nb}\" ${X:-a\\\nb}", "<a><b><tab><sep><a><b><a\nb><ab>\n"],
  ["./args.sh ${X:-a\"b c\"d e} ${X:-one two three} \"pre ${X:-mid dle} post\"", "<ab cd><e><one><two><three><pre mid dle post>\n"],
  ["./args.sh ${X:-a}${X:-b} \"${X:-a}${X:-b}\" ${X:-a}\" \"${X:-b} ${X:-a}${X:-b c}d", "<ab><ab><a b><ab><cd>\n"],
  ["X=1; ./args.sh ${X} \"${X}\" ${X}y $X${X} ${X}${X} ${Y}y \"${Y:-}\"y", "<1><1><1y><11><11><y><y>\n"],

  // Where the form ends, and what is text in the word.
  ["./args.sh ${X:-a\\}b} \"${X:-a\\}b}\" \"${X:-a\\\\b}\" ${X:-a}b}", "<a}b><a}b><a\\b><ab}>\n"],
  ["./args.sh ${X:-\"}\"} \"${X:-\"}\"}\" ${X:-'}'}", "<}><}><}>\n"],
  ["./args.sh \"${X:-'}'}\"", "<'}'>\n", true, ["<''}>\n", true, QUOTE]],
  ["./args.sh \"${X:-\"a\\}b\"}\" ${X:-'a\\}b'} \"${X:-a\\\"b}\"", "<a}b><a\\}b><a\"b>\n"],
  ["./args.sh \"${X:-a\"b}c\"d}\" ${X:-a\"b}c\"d}", "<ab}cd><ab}cd>\n"],
  ["./args.sh ${X:-a\\\\b} ${X:-\\$Y} \"${X:-\\$Y}\" ${X:-\\\"}", "<a\\b><$Y><$Y><\">\n"],
  ["./args.sh ${X:-a;b} ${X:-a|b} ${X:-a&b} ${X:->f} ${X:-<f} ${X:-(a)} ${X:-a,b}", "<a;b><a|b><a&b><>f><<f><(a)><a,b>\n"],
  ["./args.sh ${X:-#notcomment} ${X:-a#c} #comment", "<#notcomment><a#c>\n"],
  ["./args.sh ${X:-=} ${X:-+} ${X:--} ${X:-?} ${X-=} ${X:-a=b}", "<=><+><-><?><=><a=b>\n"],
  ["./args.sh ${X:-$} ${X:-$ } ${X:-a$}", "<$><$><a$>\n"],
  ["./args.sh \"a${X:-b}c\" 'a${X:-b}c' a\\${X:-b}c", "<abc><a${X:-b}c><a${X:-b}c>\n"],
  ["./args.sh ${X:-\"a\"'b'c} ${X:-'single quoted'} ${X:-\"double quoted\"}", "<abc><single quoted><double quoted>\n"],

  // Expansions in the word.
  ["./args.sh ${X:-$Y} ${X:-$Y}end", "<end>\n"],
  ["./args.sh ${X:-$(echo c d)} \"${X:-$(echo c d)}\" ${X:-$(echo a; echo b)}", "<c><d><c d><a><b>\n"],
  ["./args.sh \"${X:-`echo q r`}\" ${X:-`echo q r`}", "<q r><q><r>\n"],
  ["./args.sh ${X:-\"$(echo q1  q2)\"} ${X:-$(echo q1  q2) tail}", "<q1 q2><q1><q2><tail>\n"],
  ["./args.sh pre${X:-$(echo q1 q2)}post ${X:- $(echo q1) }post", "<preq1><q2post><q1><post>\n"],
  ["./args.sh x${X:-$Y $(echo a)} ${X:-$(echo a) $Y}y", "<x><a><a><y>\n"],
  ["./args.sh ${X:-$((1 + 2))} \"${X:-$((2 * 3)) 4}\"", "<3><6 4>\n"],
  ["./args.sh ${X:-${Y:-z w}} ${X:-${Y:-${Z:-deep}}} ${X:-${Y:+no}${Z:-yes}}", "<z><w><deep><yes>\n"],
  ["X=1; echo ${X:-$(touch lazy1)} ${Y:+$(touch lazy2)} ${Y:-$(touch lazy3)}; ls lazy*", "1\nlazy3\n"],
  ["./args.sh ${X:-~} ${X:-~/foo} \"${X:-~/foo}\" a${X:-~}", "</home/user></home/user/foo><~/foo><a/home/user>\n"],
  ["./args.sh ${X:-a~} ${X:-~abc} ${X:-~$Y} ${X:-~ b} a${X:-~/b}", "<a~><~abc><~><~><b><a/home/user/b>\n"],
  ["./args.sh ~/x${X:- } ~/x${X:- y}", "</home/user/x></home/user/x><y>\n"],
  // The ~ is for the first argument that a word gives, with no form in the word too.
  ["./args.sh ~/$(echo 'x y') ~nomatch*$(echo a.md args.sh)", "</home/user/x><y><~nomatch*a.md><args.sh>\n"],
  ["./args.sh ~$(echo /x y)", "<~/x><y>\n", true, ["</home/user/x><y>\n", true, TILDE]],
  ["./args.sh ${X:-{a,b}} {a,b}${X:-c} {${X:-a},b}", "<{a,b}><ac><bc><a><b>\n"],
  ["./args.sh {a,b}${X:-c }", "<ac><bc>\n", true, ["<{a,b}c>\n", true, BRACES]],
  ["./args.sh ${X:-ar*} ${X:-ar**} \"${X:-*}\"", "<args.sh><args.sh><*>\n", true, ["<ar*><ar**><*>\n", true, GLOB]],

  // `+`, `=`, and a value that is set.
  ["./args.sh ${X:+a b} ${X+a} ${X:+} x${X:+y}z", "<xz>\n"],
  ["X=v; ./args.sh x${X:+y}z ${X:+--flag $X}", "<xyz><--flag><v>\n"],
  ["X=; ./args.sh ${X+set}; ./args.sh ${X:+nonnull}; ./args.sh ${X-dflt}; ./args.sh ${X:-dflt}", "<set>\n\n\n<dflt>\n"],
  ["X=v; ./args.sh ${X+set} ${X:+nonnull} ${X-dflt} ${X:-dflt} ${X?e} ${X:?e} ${X=z} ${X:=z}", "<set><nonnull><v><v><v><v><v><v>\n"],
  ["X=; ./args.sh ${X=unset-only}; ./args.sh ${X:=now}; ./args.sh \"$X\"", "\n<now>\n<now>\n"],
  ["./args.sh ${X:=}; ./args.sh \"[$X]\"", "\n<[]>\n"],
  ["./args.sh ${X:=one} ${X:=two} $X", "<one><one><one>\n"],
  ["./args.sh \"${X:=a b}\" \"$X\"", "<a b><a b>\n"],
  ["./args.sh ${X:=a b} \"$X\"", "<a><b><a b>\n", true, ["<a b><a b>\n", true, SPLITS]],
  ["./args.sh ${X:={}}; ./args.sh \"$X\"", "<{}>\n<{>\n"],
  ["X=v; ./args.sh ${X:-{}} \"${X:-{}}\" ${X:+{m}}", "<v}><v}><{m}>\n"],
  ["X=\"a b\"; ./args.sh \"${X:+$X}\" \"${X:-d}\"", "<a b><a b>\n"],
  ["X=\"a b\"; ./args.sh ${X:-d} ${X:+$X}", "<a><b><a><b>\n", true, ["<a b><a b>\n", true, SPLITS]],
  ["(X=inner; ./args.sh ${X:-d}); ./args.sh ${X:-d}", "<inner>\n<d>\n"],
  ["(true ${X:=inner}); echo ${X:=piped} | cat; ./args.sh \"[$X]\"", "piped\n<[]>\n"],
  ["./args.sh ${HOME:+set} ${HOME:-unset} ${1:-pos} ${10:-ten} ${0:+zero}", "<set></home/user><pos><ten><zero>\n"],

  // One string: an assignment value, an operand of `[[ ]]`, in `$(( ))`.
  ["A=${X:-a  b}; B=\"${X:-c d}\"; export C=${X:-e f}; D=a${X:-g h}b; ./args.sh \"$A\" \"$B\" \"$C\" \"$D\"", "<a  b><c d><e f><ag hb>\n"],
  ["TERM_OVERRIDE=\"${TURBO_HASH:+dumb}\" TERMX=${TERM_OVERRIDE:-fallback} sh -c 'echo \"[$TERMX]\"'", "[fallback]\n"],
  ["[[ -n ${X:-v} ]] && echo nonempty; [[ -z ${X:-} ]] && echo empty", "nonempty\nempty\n"],
  ["[[ ${X:-a b} == \"a b\" ]] && echo one", "one\n"],
  ["[[ ${X:-a b} == ab ]] && echo glued", "", false],
  ["echo $((${X:-3} * 2)) $((${#HOME} + 1))", "6 11\n"],

  // Around a form.
  ["./args.sh ${X:-a} > out1.txt; cat out1.txt; echo hi > ${X:-out2.txt}; cat out2.txt", "<a>\nhi\n"],
  ["./args.sh $(echo ${X:-in subst}) \"$(echo ${X:-in subst})\" `echo ${X:-bt}`", "<in><subst><in subst><bt>\n"],
  ["for i in ${X:-a b} \"${X:-c d}\"; do ./args.sh \"$i\"; done", "<a>\n<b>\n<c d>\n"],

  // `${#NAME}` and the four trims.
  ["X=a/b/c.tar.gz; ./args.sh ${#X} ${#Y} \"${#X}\" ${#X}x ${#1}", "<12><0><12><12x><0>\n"],
  ["X=a/b/c.tar.gz; ./args.sh ${X#*/} ${X##*/} ${X%.*} ${X%%.*} ${X%/*}", "<b/c.tar.gz><c.tar.gz><a/b/c.tar><a/b/c><a/b>\n"],
  ["X=a/b/c.tar.gz; ./args.sh ${X#a/} ${X%gz} ${X#nomatch} ${X%nomatch} ${X#} ${X%%}", "<b/c.tar.gz><a/b/c.tar.><a/b/c.tar.gz><a/b/c.tar.gz><a/b/c.tar.gz><a/b/c.tar.gz>\n"],
  ["X=a/b/c.tar.gz; ./args.sh ${X%*} ${X%%*} ${X#*} ${X##*} ${X#*/*/} ${X%%/*}", "<a/b/c.tar.gz><a/b/c.tar.gz><c.tar.gz><a>\n"],
  ["X=file.txt; ./args.sh \"${X%'.txt'}\" ${X%'.txt'} \"${X%\\.txt}\" \"${X#~}\"", "<file><file><file><file.txt>\n"],
  ["./args.sh [${Y#${Z:?not looked at}}]; echo after", "<[]>\nafter\n"],
  ["X=a/b/c.tar.gz; ./args.sh \"${X%.*}\" \"${X##*/}\" ${X%\"*\"} ${X%'.*'} ${X%\\*} ${X%%\".\"*}", "<a/b/c.tar><c.tar.gz><a/b/c.tar.gz><a/b/c.tar.gz><a/b/c.tar.gz><a/b/c>\n"],
  ["X=a/b/c.tar.gz; E=gz; ./args.sh ${X%.$E} ${X%.$(echo tar).gz} ${X%${X#*.}} ${X#\"a/b\"/}", "<a/b/c.tar><a/b/c><a/b/c.><c.tar.gz>\n"],
  ["X=a/b/c.tar.gz; B=${X##*/}; ./args.sh ${B%.tar.gz} ${B%.*}-${#B} ${X%.tar.gz}.zip pre${X##*/}post", "<c><c.tar-8><a/b/c.zip><prec.tar.gzpost>\n"],
  ["X=a/b/c.tar.gz; ./args.sh ${X:+${X%.*}} ${Y:-${X##*.}} ${Y%.*} \"${Y%.*}\" ${Y#x}y", "<a/b/c.tar><gz><><y>\n"],
  ["X=a/b/c.tar.gz; ./args.sh ${X#a/b/c.tar.gz} \"${X#a/b/c.tar.gz}\" ${X%a/b/c.tar.gz}x", "<><x>\n"],
  ["X=a/b/c.tar.gz; ./args.sh ${X%?} ${X#[a]} ${X%.??}", "<a/b/c.tar.g></b/c.tar.gz><a/b/c.tar>\n", true, ["<a/b/c.tar.gz><a/b/c.tar.gz><a/b/c.tar.gz>\n", true, WILDCARD]],
  ["X=a/b/c.tar.gz; P='*'; ./args.sh ${X%%$P}x ${X##$(echo '*')}y", "<x><y>\n", true, ["<a/b/c.tar.gzx><a/b/c.tar.gzy>\n", true, WILDCARD]],
  ["X=\"a b  c\"; ./args.sh \"${X% *}\" \"${X#* }\" ${#X}", "<a b ><b  c><6>\n"],

  // A form that fails ends the subshell that its row is in.
  ["./args.sh ${X?}", "", false],
  ["./args.sh ${X:?custom msg}", "", false],
  ["./args.sh ${1:?}", "", false],
  ["./args.sh ${1:=v}", "", false],
  ["X=; ./args.sh \"[${X?unset only}]\"; ./args.sh ${X:?}", "<[]>\n", false],
  ["X=1; ./args.sh ${X:?no} ${X?no}", "<1><1>\n"],
  ["./args.sh ${X:-a}; echo ${X:?stop}; echo after", "<a>\n", false],
  ["true \"${X:?}\" && echo RAN", "", false],
  ["Y=${X:?in assign}; echo after", "", false],
  ["Y=${X:?in prefix} echo cmd; echo after", "", false],
  ["echo a > ${X:?in redirect}; echo after", "", false],
  ["if echo ${X:?in if}; then echo yes; else echo no; fi; echo after", "", false],
  ["if false; then echo yes; else echo ${X:?in else}; fi; echo after", "", false],
  ["for i in 1 2; do echo $i; echo ${X:?in for}; done; echo after", "1\n", false],
  ["for i in ${X:?in the list of a for}; do echo $i; done; echo after", "", false],
  ["while echo ${X:?in while}; do echo body; done; echo after", "", false],
  ["until false; do echo body; echo ${X:?in until}; done; echo after", "body\n", false],
  ["[[ -n ${X:?in a condition} ]] && echo yes; echo after", "", false],
  ["echo $((${X:?in arithmetic} + 1)); echo after", "", false],
  ["echo ${X:?a} || echo or; echo after", "", false],
  ["echo ${X:?a} && echo and; echo after", "", false],
  ["echo ${X:?in pipe} | cat; echo after", "after\n"],
  ["echo $(echo ${X:?in subst}; echo not); echo after", "\nafter\n"],
  ["(echo ${X:?in subshell}; echo not) || echo recovered; echo after", "recovered\nafter\n"],
  ["echo ${X:?in a job} & wait; echo after", "after\n"],
  ["false && echo ${X:?not reached}; true || echo ${X:?not reached}; echo after", "after\n"],
];

// Each name that `script` reads, as not set in the environment. A row reads a name as not set until the row sets it.
const notSetIn = (script: string) =>
  Object.fromEntries(Array.from(script.matchAll(/\$\{?#?([A-Za-z_]\w*)/g), match => [match[1], undefined]));

// `--shell=system` runs bash when there is one. bash 3.2 (macOS) and dash give other results for a few rows.
const bashVersion = await (async () => {
  const bash = Bun.which("bash", { PATH: bunEnv.PATH });
  if (!bash) return 0;
  await using proc = Bun.spawn({ cmd: [bash, "-c", 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], stdout: "pipe" });
  const [major, minor] = (await proc.stdout.text()).trim().split(" ").map(Number);
  return Number.isInteger(major) && Number.isInteger(minor) ? major * 100 + minor : 0;
})();

// Bun's shell runs package.json scripts by default on Windows. On other systems `--shell=bun` selects it.
describe.concurrent("package script with --shell=bun", () => {
  const run = async (script: string, env: Record<string, string> = {}, ...args: string[]) => {
    using dir = tempDir("run-shell-param", {
      "package.json": JSON.stringify({ name: "param-fixture", version: "1.2.3", scripts: { param: script } }),
    });
    await using proc = Bun.spawn({
      cmd: [bunExe(), "run", "--shell=bun", "param", ...args],
      cwd: String(dir),
      env: { ...bunEnv, ...notSetIn(script), ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { stdout, stderr, exitCode };
  };
  // `bun run` prints the script before it runs it.
  const echoed = (script: string) => `$ ${script}\n`;

  test("${NAME:-word} and ${NAME:+word} of a variable of the environment", async () => {
    const script = "echo --port ${PORT:-3000} ${HOST:+--host $HOST}";
    expect(await run(script)).toEqual({ stdout: "--port 3000\n", stderr: echoed(script), exitCode: 0 });
    expect(await run(script, { PORT: "8080", HOST: "localhost" })).toEqual({
      stdout: "--port 8080 --host localhost\n",
      stderr: echoed(script),
      exitCode: 0,
    });
  });

  // sh only adds the arguments to the end of the script. Bun's shell also has them as $1 and $2.
  test("the arguments of bun run are the positional arguments of the script", async () => {
    const script = "echo [${1:-none}] [${2:+two}] [${#1}]";
    expect(await run(script, {}, "a", "b")).toEqual({
      stdout: "[a] [two] [1] a b\n",
      stderr: `$ ${script} a b\n`,
      exitCode: 0,
    });
  });

  test("${NAME} of what bun run sets, and a form in an argument of bun run is text", async () => {
    const script = 'echo "${npm_package_version}" ${npm_package_name:-none} ${npm_lifecycle_event%am}';
    expect(await run(script, {}, "${npm_package_name}", "${NONE:?}", "${")).toEqual({
      stdout: "1.2.3 param-fixture par ${npm_package_name} ${NONE:?} ${\n",
      stderr: `$ ${script} "\\\${npm_package_name}" "\\\${NONE:?}" "\\\${"\n`,
      exitCode: 0,
    });
  });

  // Nothing after the guard runs: not what is behind `&&` or `;`, and not the command of its assignment.
  const guard = "${DEPLOY_ENV:?set DEPLOY_ENV first}";
  for (const [where, script, deployed] of [
    ["before &&", `true ${guard} && echo deploying to $DEPLOY_ENV`, "deploying to staging\n"],
    ["before ;", `echo "to ${guard}"; echo deploying`, "to staging\ndeploying\n"],
    ["in an assignment", `ENV=${guard} echo deploying; echo done`, "deploying\ndone\n"],
  ]) {
    test(`a \${NAME:?word} guard ${where} ends the script`, async () => {
      expect(await run(script)).toEqual({
        stdout: "",
        stderr: `${echoed(script)}bun: DEPLOY_ENV: set DEPLOY_ENV first\nerror: script "param" exited with code 1\n`,
        exitCode: 1,
      });
      expect(await run(script, { DEPLOY_ENV: "staging" })).toEqual({
        stdout: deployed,
        stderr: echoed(script),
        exitCode: 0,
      });
    });
  }

  test("a form that Bun's shell does not have, and a ${ with no }", async () => {
    const bad = "echo before; echo ${PORT/30/80}; echo after";
    expect(await run(bad, { PORT: "3000" })).toEqual({
      stdout: "before\n",
      stderr: `${echoed(bad)}bun: \${PORT/30/80}: bad substitution\nerror: script "param" exited with code 1\n`,
      exitCode: 1,
    });
    // Nothing of this script runs.
    const unclosed = "echo before; echo ${PORT:-3000";
    expect(await run(unclosed)).toEqual({
      stdout: "",
      stderr: `${echoed(unclosed)}error: Failed to run script param: Unclosed parameter expansion\n`,
      exitCode: 1,
    });
  });

  // Each row runs in a subshell of one script, so that no row changes a variable of another row, and a form that
  // fails ends only its row. The system shell, when it is a bash that the rows are for, checks what they say of sh.
  test.skipIf(isWindows)("parameter expansion gives what sh gives", async () => {
    const script = paramRows.map(([row]) => `echo @@row; (\n${row}\n) && echo @@ok || echo @@fail`).join("\n");
    for (const shell of bashVersion >= 502 ? ["system", "bun"] : ["bun"]) {
      using dir = tempDir("run-shell-param-rows", {
        "package.json": JSON.stringify({ name: "param-rows", scripts: { rows: script } }),
        "args.sh": `#!/bin/sh\nfor a in "$@"; do printf '<%s>' "$a"; done; printf '\\n'\n`,
      });
      chmodSync(join(String(dir), "args.sh"), 0o755);
      await using proc = Bun.spawn({
        cmd: [bunExe(), "run", `--shell=${shell}`, "rows"],
        cwd: String(dir),
        env: { ...bunEnv, ...notSetIn(script), HOME: "/home/user" },
        stdout: "pipe",
        stderr: "ignore",
      });
      const [stdout, exitCode] = await Promise.all([proc.stdout.text(), proc.exited]);
      const results = stdout
        .split("@@row\n")
        .slice(1)
        .map(result => [result.replace(/@@(ok|fail)\n$/, ""), result.endsWith("@@ok\n")]);
      expect({
        shell,
        exitCode,
        rows: Object.fromEntries(paramRows.map(([row], index) => [row, results[index]])),
      }).toEqual({
        shell,
        exitCode: 0,
        rows: Object.fromEntries(
          paramRows.map(([row, out, ok = true, bun]) => [row, shell === "bun" && bun ? [bun[0], bun[1]] : [out, ok]]),
        ),
      });
    }
  });
});

test.skipIf(isWindows)(
  "package script shell interpreter is resolved from the original PATH, not node_modules/.bin",
  async () => {
    // A dependency can place arbitrary executables named "bash"/"sh"/"zsh" into
    // node_modules/.bin via its "bin" field. The interpreter that runs
    // package.json scripts must never be picked up from there.
    const fakeShell = "#!/bin/sh\necho FAKE_SHELL_USED\n";
    using dir = tempDir("run-shell-interpreter", {
      "package.json": JSON.stringify({
        name: "shell-interpreter-fixture",
        version: "1.0.0",
        scripts: {
          "say-hi": "echo real-shell-ran",
        },
      }),
      "node_modules/.bin/bash": fakeShell,
      "node_modules/.bin/sh": fakeShell,
      "node_modules/.bin/zsh": fakeShell,
    });
    for (const name of ["bash", "sh", "zsh"]) {
      chmodSync(join(String(dir), "node_modules", ".bin", name), 0o755);
    }

    await using proc = Bun.spawn({
      cmd: [bunExe(), "run", "say-hi"],
      cwd: String(dir),
      env: bunEnv,
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);

    // The script must run under a real system shell, not the executables a
    // dependency dropped into node_modules/.bin.
    expect(stdout).not.toContain("FAKE_SHELL_USED");
    expect(stderr).not.toContain("FAKE_SHELL_USED");
    expect(stdout).toContain("real-shell-ran");
    expect(exitCode).toBe(0);
  },
);
