# soup

soup is a fork of [bun](https://github.com/oven-sh/bun) that gets one new feature every day.

Every feature is a single commit on top of upstream `main`. The stack is rebased onto upstream
once a day, so with `upstream` pointing at oven-sh/bun:

```sh
git log --oneline upstream/main..main   # everything soup adds, one commit per feature
git diff upstream/main...main           # the whole delta
git cherry-pick <sha>                   # take one feature
```

Rules of the house:

- One feature per day, shipped with an implementation, a test, types, and docs.
- Each feature is written the way a bun PR would be, so it can be cherry-picked as is.
- Nothing here is published anywhere. Upstreaming is bun's call.
- A feature that lands upstream, or that stops being worth carrying, is dropped from the stack
  and listed under [Dropped](#dropped).

## Features

### 2026-08-15: `Bun.semver.parse()`

`Bun.semver` could compare versions (`order`) and match them against ranges (`satisfies`), but
there was no way to get at the pieces of a version without a regex. `parse()` returns the
components, or `null` when the input is not a complete `major.minor.patch` version, so it doubles
as a validity check.

```ts
Bun.semver.parse("v1.2.3-beta.1+build.5");
// { major: 1, minor: 2, patch: 3, prerelease: ["beta", 1], build: ["build", "5"], version: "1.2.3-beta.1" }

Bun.semver.parse("^1.2.3"); // null
Bun.semver.parse(pkg.version) !== null; // valid?
```

It reuses the parser behind `order`/`satisfies`/`bun install`, so the three agree on what a
version is. The result shape follows node-semver's `SemVer` (numeric prerelease identifiers are
numbers, `version` leaves out build metadata) to make switching easy.

Files: `src/semver_jsc/SemverObject.rs`, `src/semver/Version.rs` (exposes the consumed length),
`packages/bun-types/bun.d.ts`, `docs/runtime/semver.mdx`, `test/cli/install/semver.test.ts`,
`test/integration/bun-types/fixture/bun.ts`.

### 2026-08-15: `wc` shell builtin

The first example in the Bun Shell docs pipes into `wc`, but `wc` was not a builtin, so the
example (and every `| wc -l` in a script) only worked where coreutils happened to be installed,
which on Windows is usually nowhere. `wc` is now a builtin on every platform: `-l`, `-w`, `-c` and
`-m` (UTF-8 characters), in any combination, reading stdin or any number of files, with a `total`
line for more than one file. An unreadable operand is reported on stderr, sets the exit code to 1
and does not stop the others from being counted, like wc(1).

```ts
await $`cat access.log | wc -l`.text(); // "1042\n"
await $`wc -l src/*.ts`.text();
//  12 src/a.ts
// 240 src/b.ts
// 252 total
```

Columns are padded to the widest count being printed, so a single count is a bare number and
multi-file output lines up; GNU and BSD wc pad to different fixed widths here, and scripts split on
whitespace anyway. `-L` is rejected as unsupported rather than silently ignored.

Reading files needed one fix underneath: the shell's `IOReader` always registered its fd with
epoll/kqueue, which fails with `EPERM` for regular files and `/dev/null`. Non-pollable fds are now
read on the next event-loop turn through `bun_io`'s existing unpolled read loop, so the builtin sees
the same chunk/EOF callbacks either way. This also makes the (experimental on POSIX) builtin `cat`
work on `cat file`, `cat < file` and a `/dev/null` stdin.

Files: `src/runtime/shell/builtin/wc.rs`, `src/runtime/shell/Builtin.rs`, `src/runtime/shell/mod.rs`,
`src/runtime/shell/IOReader.rs`, `src/runtime/shell/interpreter.rs` (exposes `is_pollable`),
`docs/runtime/shell.mdx`, `test/js/bun/shell/commands/wc.test.ts`, `test/js/bun/shell/exec.test.ts`.

### 2026-08-17: `bun test --dry-run`

There was no way to ask `bun test` what it was about to run. Checking a `-t` pattern, a
`--changed` or `--shard` selection, or what a leftover `.only` still covers meant running the suite
and reading the results. `--dry-run` loads the test files exactly like a real run and prints every
test with the result it would get without executing anything: tests that would run are `pending`
(`…`, or `(pending)` without colors), skip/todo tests keep their markers, and tests dropped by `-t`
or `.only` are left out, as usual. No test callback or hook runs, including hooks from `--preload`
scripts. The summary says `Found N tests across M files`; the exit code is 0 unless no files are
found, a file fails to load or the `-t` pattern matches nothing, which a real run would fail on as
well.

```sh
bun test --dry-run -t "math"
# math.test.ts:
# (pending) math > adds
# (skip) math > subtracts
# (todo) math > multiplies
#
#  1 pending
#  1 skip
#  1 todo
# Found 3 tests across 1 file. [12.00ms]
```

The runner already had a `Pending` result that the reporter knew how to print but that never
reached it, because every sequence gets a real result before it is reported. The dry run hooks in
at the collection-to-execution hand-off: instead of building the execution order it walks the
collected describe tree with the same pruning rules and hands each test to the reporter with
`Pending`, or with the skip/todo/filtered-out result that execution would have assigned to it
without running it. Because it goes through the normal reporter, `--dots`, `--only-failures`,
`--reporter=junit` (pending tests become `<skipped message="dry run" />`, so a dry run doubles as
a test inventory export) and the `-t ... matched 0 tests` error all work unchanged. Coverage,
`--rerun-each`, `--update-timings` and `--parallel` are switched off under `--dry-run`, since
nothing executes; the header reads `bun test vX.Y.Z DRY RUN` so the output cannot be mistaken for
a passing run.

Files: `src/runtime/test_runner/bun_test.rs` (dry-run walk), `src/runtime/test_runner/jest.rs`
(`Summary.pending`), `src/runtime/cli/test_command.rs` (summary, header, junit, flag interactions),
`src/runtime/cli/Arguments.rs`, `src/options_types/context.rs`, `completions/bun.zsh`,
`docs/test/discovery.mdx`, `docs/snippets/cli/test.mdx`, `test/cli/test/bun-test.test.ts`.

### 2026-08-18: `.lines()` on `ReadableStream` and `Blob`

Reading something line by line is the most common thing a script does with a file, a subprocess or
stdin, and bun had no direct way to do it: `ReadableStream` has `.text()`, `.json()`, `.bytes()` and
`.blob()`, which all read everything at once, and splitting chunks into lines by hand means
handling a line or a UTF-8 sequence cut in half by a chunk boundary. `Bun.file(path).lines()` is
also an API people already assume exists (oven-sh/bun#6692 is a report that it does not). `lines()`
now exists on `ReadableStream` and on `Blob`, so it works on `Bun.file()`, `Bun.stdin`, S3 files,
`response.body`, `proc.stdout` and in-memory blobs alike. It returns an async iterator of strings:
the stream is decoded as UTF-8 (string chunks are taken as they are), a line ends at `\n`, a `\r`
before it is dropped, the line ending is not part of the line, text after the last newline is the
final line and a trailing newline does not produce an empty extra line.

```ts
for await (const line of Bun.file("access.log").lines()) {
  if (line.includes(" 500 ")) console.log(line);
}

for await (const line of (await fetch(url)).body!.lines()) {
  handle(JSON.parse(line)); // NDJSON
}

await Array.fromAsync(Bun.stdin.lines());
```

`stream.lines()` is `for await (const chunk of stream)` plus line splitting, and keeps its
semantics: calling it locks the stream immediately, leaving the loop early cancels the stream (so a
file is closed), and an error from the source (such as `ENOENT`) surfaces where `stream.values()`
would surface it. `blob.lines()` is `blob.stream().lines()`, so a file is read incrementally and a
`slice()` is honoured. Both are small JS builtins attached to the native prototypes, the same way
`Glob.prototype.scan` is; a line that spans chunks is collected in an array and joined once, so a
huge line does not get re-copied per chunk. `.name` of the new functions is empty, which is a
pre-existing property of every builtin-backed method in bun (`Buffer.prototype.readInt8.name` is
empty too) and was reported separately.

Files: `src/js/builtins/ReadableStream.ts`, `src/js/builtins/Blob.ts`,
`src/jsc/bindings/webcore/streams/JSReadableStream.cpp`, `src/runtime/webcore/Blob.bind.ts`,
`packages/bun-types/overrides.d.ts`, `packages/bun-types/globals.d.ts`, `docs/runtime/streams.mdx`,
`docs/runtime/file-io.mdx`, `test/js/web/streams/streams.test.js`, `test/js/web/fetch/blob.test.ts`,
`test/js/bun/util/bun-file-read.test.ts`, `test/integration/bun-types/fixture/streams.ts`,
`test/integration/bun-types/bun-types.test.ts` (the global `ReadableStream` under `lib.dom` lacks the
bun methods, `lines` included, which that test records).

### 2026-08-19: `Bun.INI.parse()`

Bun ships parsers for JSON5, JSONC, TOML, YAML, XML and markdown as `Bun.*` objects, and it has had
an INI parser for years, because `bun install` reads `.npmrc` with it, but there was no way to call
that parser from JavaScript. INI is still what `.npmrc`, `.gitconfig`, `php.ini`, systemd units and
a lot of application config files are written in, so scripts end up pulling in the npm `ini` package
for a format bun can already read. `Bun.INI.parse()` (also `import { INI } from "bun"`) now exposes
it. It takes a string, UTF-8 bytes or a `Blob` like `Bun.TOML.parse()` and returns a plain object.

```ts
Bun.INI.parse(`
name = my-app
debug

[database]
host = localhost
port = 5432

[database.replicas]
host[] = db-1
host[] = db-2
`);
// { name: "my-app", debug: true,
//   database: { host: "localhost", port: "5432", replicas: { host: ["db-1", "db-2"] } } }
```

The dialect is the npm `ini` package's, which the existing parser already implements (its test
fixture is npm/ini's), so `Bun.INI.parse` is a drop-in for `ini.parse`: `;`/`#` comments, a bare key
is `true`, `true`/`false`/`null` convert and everything else unquoted is a string, a quoted value is
read as JSON, `key[]` builds arrays, `[a.b]` nests and `[a\.b]` does not, `__proto__` keys are
dropped. Two things differ from the `.npmrc` use of the parser: `${VAR}` is left as written instead
of being expanded from the environment (an npm config feature that has no business in a general
parser, and a surprise in any file that contains a literal `$`), which is done by making the parser's
environment optional, and a leading UTF-8 BOM is skipped, as `Bun.TOML.parse` and `Bun.YAML.parse`
do. The parser has no syntax errors, so the function only throws when given `undefined`/`null`. The
types give it a closed value type (`INI.Value`, `INI.Section`) in the style of `Bun.XML`, rather than
`object`. `stringify` is left for another day.

Files: `src/runtime/api/INIObject.rs`, `src/runtime/api/INIObject.bind.ts`, `src/runtime/api.rs`,
`src/runtime/Cargo.toml`, `Cargo.lock`, `src/ini/lib.rs` (optional env, BOM),
`src/install_jsc/ini_jsc.rs`, `src/jsc/bindings/BunObject.cpp`, `packages/bun-types/bun.d.ts`,
`docs/runtime/ini.mdx`, `docs/docs.json`, `docs/runtime/bun-apis.mdx`, `test/js/bun/ini/ini.test.ts`,
`test/integration/bun-types/fixture/ini.ts`.

### 2026-08-20: the rest of the common `[[ ... ]]` tests

The shell's `[[ ... ]]` knew seven tests: `-f`, `-d`, `-c`, `-z`, `-n`, `==` and `!=`. Everything else
that bash scripts reach for was a parse error ("Conditional expression operation: -e, is not
supported right now"), which is the first thing a script ported to `$` trips over: `[[ -e $f ]]`,
`[[ $COUNT -gt 0 ]]`, `[[ $a = $b ]]`, `[[ out.js -nt in.ts ]]`. The parser already had the whole
operator table and the interpreter already did its `stat` on the thread pool, so this adds the
missing evaluations rather than new machinery:

- file tests `-e`, `-s`, `-b`, `-p`, `-S`, and `-L`/`-h`, which `lstat` so a dangling link still counts;
- `-nt`, `-ot` and `-ef` on two files, comparing mtimes to the nanosecond, with bash's answers when one
  side is missing (`a -nt missing` holds, `missing -nt a` does not);
- integer comparisons `-eq`, `-ne`, `-lt`, `-le`, `-gt`, `-ge` on 64-bit decimal integers. As in bash's
  `[[ ]]`, an empty operand (an unset variable) is 0; anything else that is not an integer prints
  `[[: x: integer expression expected` and fails the test with exit 1, the way bash reports it;
- `=` as a spelling of `==`, and a negative number as the first operand (`[[ -1 -lt 0 ]]`), which the
  parser used to reject as an unknown operator.

```ts
await $`[[ dist/index.js -nt src/index.ts ]] || bun build ./src/index.ts --outdir dist`;
await $`[[ -s ${logFile} ]] && cat ${logFile}`;
if ((await $`[[ ${retries} -gt 0 ]]`.nothrow()).exitCode === 0) {
  /* ... */
}
```

The stat task now carries both operands and stats each one in the same thread-pool hop; an empty
operand is reported as missing there too, so Windows' `stat("")` (which returns the cwd) cannot make
`[[ "" -ot x ]]` lie. Still missing after today: `-r`/`-w`/`-x` (want `access(2)` plus a decision
about what executable means on Windows), `<`/`>` string ordering (the lexer reads them as
redirections inside `[[ ]]`), and `&&`/`||`/`!` inside a single `[[ ]]`, which remain parse errors as
before. The shell docs had no section on `[[ ]]` at all, so one was added with the full table. The
tests were run on Linux; the Windows and macOS builds were only type-checked (`bun run rust:check-all`),
and the Windows path reuses the existing `shell_get_path` rewriting plus `bun_sys::lstat`.

While running clippy over the stack, the day-1 `wc` builtin had one `needless_pass_by_value` hit in
its `on_io_writer_chunk`; that commit was amended to consume the error the way the other builtins do.

Files: `src/shell_parser/parse.rs` (supported table, `=`, negative operands),
`src/runtime/shell/states/CondExpr.rs`, `src/runtime/shell/dispatch_tasks.rs` (two-operand stat task),
`src/runtime/shell/interpreter.rs` (`shell_lstatat`), `src/bun_core/util.rs` (`S::ISBLK`),
`docs/runtime/shell.mdx`, `test/js/bun/shell/bunshell.test.ts`.

### 2026-08-21: `bun outdated --json`

`bun outdated` only produced a table, so anything that wanted the information (a CI check, a
dependency dashboard, an update bot, an editor) had to scrape box-drawing characters, or run
`npm outdated --json` against a project npm did not install. `bun audit`, `bun info` and the
`bun pm` commands already take `--json`, and `bun outdated` had the flag stubbed out in two comments
since the command was written (oven-sh/bun#39534, filed this week, lists JSON output as the biggest
gap against npm and pnpm). `--json` now prints an array with one object per row of the table and
nothing else on stdout, so `bun outdated --json | jq` works; the `bun outdated v1.x` header is not
printed, and errors and the manifest download progress go to stderr as before.

```sh
bun outdated --json
# [
#   {
#     "name": "eslint",
#     "current": "8.57.1",
#     "update": "8.57.1",
#     "latest": "9.20.0",
#     "type": "devDependencies",
#     "workspace": "my-app",
#     "catalog": null
#   }
# ]

# fail CI when something can be updated without changing package.json
bun outdated --json -r | jq -e 'map(select(.current != .update)) == []'
```

`name` is the name in package.json (what `bun update <name>` and the positional filters use), `type`
is the package.json section, `workspace` is always present (the table only shows the column when it
is filtered), and `catalog` is `null`, `"default"` or the catalog name, the encoding `bun audit fix
--json` already uses. Catalog rows are not folded into one `catalog (a, b)` row as in the table:
each workspace gets its own object, since a consumer can group and a folded string cannot be
ungrouped. Objects come out in the table's order (dependencies, dev, peer, optional); nothing
outdated prints `[]`, as do the early exits for an unknown root package and a dependency pattern
that cannot match. The minimum-release-age `*` marker has no JSON counterpart: the versions are the
ones the table prints, which are also the ones `bun update` would install.

The implementation keeps the three version strings the first pass already formats to size the
columns, instead of computing them a third time; that pass formatted the _current_ version with the
manifest's string buffer in the "no version satisfies the range" fallback, although the current
version comes from the lockfile, so the JSON would have carried a wrong prerelease tag there. The
fallback now uses the lockfile buffer; upstream oven-sh/bun#38649 (open) changes the same two lines,
so that part of this patch disappears when it lands. The
header moved after argument parsing so it can be skipped, which also makes `bun outdated --help`
start with `Usage:` like every other command instead of a version line. The JSON tests run against
the test registry and pin the exact documents, including a row where current, update and latest all
differ (install `no-deps@1.0.0`, then widen the range to `^1.0.0`; the lockfile keeps 1.0.0).

Files: `src/runtime/cli/outdated_command.rs`, `src/install/PackageManager.rs` (`supports_json_output`),
`src/install/PackageManager/CommandLineArguments.rs` (flag, help), `completions/bun.zsh`,
`docs/pm/cli/outdated.mdx`, `docs/snippets/cli/outdated.mdx`, `test/cli/install/bun-install-registry.test.ts`.

### 2026-08-22: `ignore` option for `Bun.Glob` scans

`Bun.Glob` could only say what to include. Leaving things out meant filtering the results afterwards,
which still walks every `node_modules` and `dist` directory first, and that walk is what makes a scan
of a project slow. It is also the first option people moving from `fast-glob`, `globby` or
`node:fs.glob` look for (oven-sh/bun#8182, open since early 2024). `scan()` and `scanSync()` now take
`ignore`: one glob pattern or an array of them, in the same syntax as the main pattern. A path that
matches an ignore pattern is left out, and a directory that matches is not entered at all, so an
ignored tree costs one `readdir` entry instead of a traversal.

```ts
const glob = new Glob("**/*.ts");

for await (const file of glob.scan({
  ignore: ["**/node_modules/**", "dist/**", "**/*.test.ts"],
})) {
  // never a test file, nothing under any node_modules or under the root dist
}
```

Patterns are matched against the normalized path relative to `cwd`, with `absolute` and without it,
so `dist/**` covers only the root `dist` and `**/dist/**` every one. With `absolute: true` the cwd
prefix is stripped before matching (cwd is normalized the way the walker normalizes the paths it
joins, so a trailing slash or `/.` in `cwd` does not break it). Without it, a path that the pattern
spells with a `..` or a `.` is normalized first. An absolute glob pattern is matched against the full
path. Directory pruning tests the directory path as is. It tests it with a trailing `/` too for a
pattern that has a `**`, or a `/` at its end or at the end of an alternative, because the matcher
does not let `dist/**` match `dist` but does let it match `dist/`. `dist/*` is not asked that way: its
`*` matches nothing as well, and `dist` would go with what is in it. Node's `fs.glob` `exclude`
decides the same way, and it gives gitignore semantics (a bare `dist` skips the whole tree) where
fast-glob only filters. For the patterns people actually write (`**/node_modules/**`,
`dist/**`, `**/*.test.ts`, a bare directory name, a brace group) the results are identical to
fast-glob's, which the tests check against the real package. Separators in ignore patterns are `/`, as
in `Glob.match()`; on Windows that matches `\` in paths as well. An `ignore` value that is not a
string or an array of strings throws. A `./` in front of the scanned pattern or of an
ignore pattern does not count: `./**/*.ts` reports `./src/a.ts`, and `src/**` and `./src/**` both
leave it out. (Until 2026-11-26 neither did, and `./**/*.ts` with `ignore: ["node_modules"]` gave
the files of `node_modules`. Three more repairs are of that day. `absolute` changed what a pattern was
asked about when the scanned pattern had a `..` or a `.` in it, so `../other/*.ts` with
`ignore: "../other/*.test.ts"` left the test files out only without `absolute`. `dist/*` left out the
directory `dist` too. And `.//src` was read as `/src`, and `./!x` as a negation.)

The check lives in the walker, at the two points every result funnels through
(`prepare_matched_path` and its symlink twin) and before a directory work item is pushed, including a
followed symlink to a directory. The patterns and the question about a path are
`bun_glob::IgnoreList` (`src/glob/ignore.rs`), which the walker holds through an `Arc`. With no
patterns it is one test of an `Option` per entry. The shell's
`BunGlobWalkerZ`, the `bun install` workspace globs and `--filter` share the walker and never set
patterns, so they are unchanged. The test that proves a directory is skipped rather than filtered puts
a broken symlink inside `node_modules` and scans with `throwErrorOnBrokenSymlink`: without `ignore`
the scan throws `ENOENT`, with `"**/node_modules/**"` it does not. A pre-existing bug turned up on the
way and was reported separately rather than fixed here: an absolute pattern with no glob syntax
(`new Glob("/abs/file").scanSync()`) yields nothing, because that early-exit path never records the
match.

Files: `src/glob/GlobWalker.rs`, `src/glob/ignore.rs`, `src/glob/lib.rs`, `src/runtime/api/glob.rs`,
`packages/bun-types/bun.d.ts`, `docs/runtime/glob.mdx`, `test/js/bun/glob/scan.test.ts`,
`test/integration/bun-types/fixture/bun.ts`.

### 2026-08-23: `.env` changes restart `--watch` and `--hot`

`bun --watch` restarts the process when any imported file changes, but not when a `.env` file does,
although bun is the one that loaded it. Edit `PORT` or a database URL in `.env` while `bun --watch
server.ts` runs and nothing happens until the next source edit, which then silently picks the new
values up (oven-sh/bun#2521, open since 2023). Node's `--watch` already restarts on a change to its
`--env-file` files. Bun now watches every `.env` file it loaded at startup: the default set
(`.env`, `.env.local`, `.env.development`, ... as selected by `NODE_ENV`) and each `--env-file`, whether
relative or absolute. A change to one of them restarts the process exactly like a source change,
for `bun run --watch`, `bun test --watch` and the `--hot` variants.

```sh
bun --watch server.ts
# edit .env: the process restarts and process.env reflects the file
```

Under `--hot` the restart is deliberate rather than a soft reload: environment variables are read
once at startup, by user code but also by bun itself (`NODE_ENV`, `TZ`, proxy and TLS settings), and
`process.env` is a snapshot that user code may have written to, so re-applying a file in place would
be wrong in several ways a restart is not. The files are registered with the existing watcher right
after it starts, by the same path-only route the entry point uses, so a missing-then-created `.env`
is not picked up until the next restart. On the watcher thread a `--hot` event on one of these hashes
takes the same restart path `--watch` uses; under `--watch` nothing special is needed, the file is
just another watched file, including the `--watch-kill-signal` handling. On Windows `--hot` does not
register them, because a restart there goes through the `--watch` manager process that `--hot` does
not have. The dotenv loader now exposes the list of files it read, in the order its `[0.05ms] ".env"`
line prints them.

Files: `src/dotenv/env_loader.rs` (`Loader::loaded_files`), `src/jsc/VirtualMachine.rs`
(`add_env_files_to_watcher_if_needed`), `src/jsc/hot_reloader.rs`, `src/runtime/cli/run_command.rs`,
`src/runtime/cli/test_command.rs`, `docs/runtime/watch-mode.mdx`, `docs/runtime/environment-variables.mdx`,
`test/cli/watch/watch.test.ts`, `test/cli/hot/hot.test.ts`.

### 2026-08-24: `bun test --reporter=json`

`bun test` could report to the console, as dots, or as JUnit XML. Anything that wanted the results as
data (a CI dashboard, an editor integration, a script deciding what to rerun, `jq`) had to parse the
XML or scrape the console output, and the format the JavaScript ecosystem actually speaks is Jest's
`--json` document, which Vitest's JSON reporter emits too, so tools already exist for it
(oven-sh/bun#2984, the reporters issue, asks for a JSON reporter specifically). `--reporter=json` now
writes that document: to `--reporter-outfile` when given, otherwise to stdout once the run is over.
`bun test` prints its console output to stderr, so stdout holds only the document (the `bun test vX`
header is skipped in that mode), and the console reporter is unchanged either way.

```sh
bun test --reporter=json --reporter-outfile=results.json
bun test --reporter=json 2>/dev/null | jq '.testResults[] | select(.status == "failed") | .name'
```

```json
{
  "numTotalTestSuites": 2,
  "numPassedTestSuites": 1,
  "numFailedTestSuites": 1,
  "numPendingTestSuites": 0,
  "numRuntimeErrorTestSuites": 0,
  "numTotalTests": 3,
  "numPassedTests": 2,
  "numFailedTests": 1,
  "numPendingTests": 0,
  "numTodoTests": 0,
  "startTime": 1724500000000,
  "success": false,
  "testResults": [
    {
      "name": "/app/math.test.ts",
      "status": "failed",
      "startTime": 1724500000012,
      "endTime": 1724500000031,
      "message": "",
      "assertionResults": [
        {
          "ancestorTitles": ["math"],
          "fullName": "math subtracts",
          "title": "subtracts",
          "status": "failed",
          "duration": 1.08,
          "failureMessages": [
            "AssertionError: expect(received).toBe(expected)\n\nExpected: 1\nReceived: 2\n\n      at math.test.ts:8:19\n"
          ],
          "location": { "line": 7, "column": 3 }
        }
      ]
    }
  ]
}
```

The shape is Jest's, field for field, with the same status vocabulary (`test.skip` is `pending`,
`test.todo` is `todo`; a file is `failed`, `passed`, or `skipped` when every test in it is skipped). Two
things Jest leaves empty by default are filled in. `location` is the `test()` call's position: the
runner already captured the line for JUnit, and the C++ stack walk now also returns the column (and
feeds the source map a zero-based column, which it had been given a one-based one), so the field is
complete rather than `null`. `message` on a file entry carries errors thrown outside of any test: a
file that fails to load, a throwing `describe` body, an unhandled error between tests. Such a file is
`failed` and counted in `numRuntimeErrorTestSuites`, and as in Jest it is not a failed _test_, which is
the one place the document and the console summary count differently (the console folds a load
failure into `fail`). `failureMessages` holds the error name, message and stack the way the JUnit
`<failure>` body does; timeouts, `.failing` tests that pass and `expect.assertions` misses get fixed
messages. Tests `-t` or `.only` leave out are not listed, matching the console, and a `--dry-run`
lists every test as `pending`. The document is also written when `--bail` stops the run, and
`[test.reporter] json = "path"` in bunfig.toml configures it like `junit`.

The reporter consumes the same `TestCaseReport` record the JUnit reporter does (upstream introduced
it in oven-sh/bun#40678, and this patch was re-ported onto it on 2026-08-28): the serial runner hands
each finished test to both reporters, and under `--parallel` the coordinator forwards
`--reporter=json` to the workers, whose `TestDone` frames carry the record; the coordinator replays
them in the run's file order into its own `JsonReporter`, closing a crashed worker's file with a
failed entry. The record gained the column of the `test()` call, and the `FileDone` frame gained the
error a file threw outside of any test, so the parallel document matches the serial one. The error
capture is `TestFailure`, recorded through the `on_print_error_zig_exception` hook into
`CommandLineReporter.test_failure` for an error the runner attributes to a test, or into the new
`file_failure` slot for one it does not. While testing it, a pre-existing quirk showed up:
`bunfig.toml` is applied after the `bun test` flags are parsed, so a `junit = ...` (or `json = ...`)
path in the config wins over `--reporter-outfile` on the command line.

Files: `src/runtime/cli/test/JsonReporter.rs`, `src/runtime/cli/test_command.rs` (`TestCaseReport`,
`CommandLineReporter::file_failure`, `write_reports_if_needed`),
`src/runtime/cli/test/parallel/{Frame,Coordinator,runner,aggregate}.rs`, `src/runtime/cli/mod.rs`,
`src/runtime/cli/Arguments.rs`, `src/runtime/error.rs`, `src/options_types/context.rs`,
`src/bunfig/bunfig.rs`, `src/runtime/test_runner/{bun_test,Execution,jest,ScopeFunctions,Collection}.rs`
(`column_no`, `capture_test_location`), `src/jsc/bindings/bindings.cpp` (`Bun__CallFrame__getLineAndColumn`),
`completions/bun.zsh`, `completions/bun-cli.json`, `docs/test/reporters.mdx`, `docs/test/configuration.mdx`,
`docs/runtime/bunfig.mdx`, `docs/snippets/cli/test.mdx`, `test/cli/test/bun-test.test.ts`,
`test/cli/test/parallel.test.ts`.

### 2026-08-25: `Bun.CSV`

Bun parses JSON, JSONC, JSON5, TOML, YAML, XML, INI and markdown out of the box, and nothing for
CSV, which is still how spreadsheets, databases and most data exports hand tabular data around.
Scripts pull in papaparse or csv-parse for a format that fits in a few hundred lines; oven-sh/bun#6722
asked for CSV support in 2023 and the zig-era oven-sh/bun#19167 never landed. `Bun.CSV.parse()` and
`Bun.CSV.stringify()` (also `import { CSV } from "bun"`) now exist next to the other parsers. `parse`
takes a string, UTF-8 bytes or a `Blob` like `Bun.TOML.parse` and returns records; `stringify` writes
them back.

```ts
import { CSV } from "bun";

CSV.parse("name,age\nAda,36\nGrace,45\n");
// [{ name: "Ada", age: "36" }, { name: "Grace", age: "45" }]

CSV.parse("name,age\nAda,36\n", { header: false });
// [["name", "age"], ["Ada", "36"]]

CSV.parse("Ada\t36\n", { header: ["name", "age"], delimiter: "\t" });
// [{ name: "Ada", age: "36" }]   (typed Record<"name" | "age", string>[])

CSV.stringify([{ name: "Ada", note: 'says "hi"' }]);
// 'name,note\nAda,"says ""hi"""\n'
```

The format is RFC 4180 plus what every reader accepts in practice: `\n`, `\r\n` and a lone `\r` end a
record, a quoted field may span lines and doubles its quote to escape it, a quote inside an unquoted
field is literal, a leading byte order mark is skipped. Fields are strings, always; CSV has no types
and guessing them (`007`, `1e5`, `TRUE`) is how data gets corrupted, so no `dynamicTyping`. Options:
`header` (`true` by default: the first record names the columns and records are objects; `false` for
arrays; an array of names for a file without a header row, which also types the result), `delimiter`
and `quote` (any single character, so TSV and `;` files work), `trim` (strip spaces and tabs around
fields, and recognize a quote after them, as Python's `skipinitialspace` does), and `skipEmptyLines`
(on by default). With named columns a short record leaves the missing columns `""` and extra fields
are dropped, as d3-dsv does. An unterminated quote, or text between a closing quote and the next
delimiter, is a `SyntaxError` that names the line; silently swallowing the rest of the file into one
field, which the lenient parsers do, is worse than an error that points at the row. `stringify` takes
all-array or all-object rows, writes a header from `columns` or the first row's keys, ends every
record with `\n` so outputs concatenate, quotes only what needs it (delimiter, quote, line break, or a
leading/trailing space or tab so `trim` round-trips), and converts values the way `JSON.stringify` and
csv-stringify do: `null`/`undefined` empty, `Date` as ISO, nested objects as JSON, functions and
symbols empty.

The parser scans the UTF-8 bytes with the SIMD `index_of_any` for the next delimiter or line break,
so an unquoted field costs one scan and one string allocation, and a quoted field is handed to the
string constructor straight from the input unless it has `""` inside, which is the only case that
copies into a scratch buffer first. It goes through the same input scaffold as the other
`Bun.*.parse` functions. Column names are atomized once per parse, so the per-row property puts hit
the atom table instead of hashing the name each time. Left for later: a cached `Structure` with
`putDirectOffset` for object rows (what `Bun.sql` does for its rows), a streaming parser for files
that do not fit in memory, and `import x from "./data.csv"`.

While rebasing, upstream oven-sh/bun#40374 had renamed `JSValue::to_slice` to `to_utf8`, which the
2026-08-22 glob patch used; that commit was amended.

Files: `src/runtime/api/CSVObject.rs`, `src/runtime/api/CSVObject.bind.ts`, `src/runtime/api.rs`,
`src/jsc/bindings/BunObject.cpp`, `packages/bun-types/bun.d.ts`, `docs/runtime/csv.mdx`, `docs/docs.json`,
`docs/runtime/bun-apis.mdx`, `test/js/bun/csv/csv.test.ts`, `test/integration/bun-types/fixture/csv.ts`.

### 2026-08-26: `head` and `tail` shell builtins

After `wc`, `head` and `tail` are the commands a script most often pipes into, and neither was a
builtin, so `| head -n 5`, `tail -n +2 data.csv` (skip the header row) and `tail -n 1 app.log` only
worked where coreutils happened to be installed, which on Windows is usually nowhere. Both are now
builtins on every platform: `-n N` and `-c N` (also `-N`, `--lines=N`, `--bytes=N`), `head -n -N`
(everything but the last N), `tail -n +K` and `tail -c +K` (everything from line or byte K on), any
number of file operands with `-` for stdin, and `==> name <==` headers for more than one file (`-q`
never, `-v` always). An unreadable operand is reported on stderr, sets the exit code to 1 and does
not stop the others from being printed, like wc(1). Output matches GNU coreutils byte for byte in
every case the tests cover, including an unterminated last line, which both print as it is.

```ts
await $`git log --oneline | head -n 5`;
await $`tail -n +2 data.csv | wc -l`; // rows without the header
const last = await $`tail -n 1 app.log`.text();
await $`yes | head -n 3`; // "y\ny\ny\n", and it ends
```

The two commands are one program with the selection inverted, so they share one module:
`Head` and `Tail` differ in how they read a sign on the count (`-N` means "all but the last N" to
head and "the last N" to tail, `+K` is "from K on" to tail) and in the name on their messages. A
`Selection` is fed every chunk of an input and says which bytes to write now, so `head` and
`tail -n +K` stream: a chunk is written as it arrives, and the first lines of a 10 GB file cost
one chunk's read. The "last N" selections keep the retained suffix in a buffer that is compacted once its
dead prefix reaches half the buffer; finding where the last N lines start walks backwards over the
kept lines when fewer are kept than dropped, so `tail -n 1` of a million lines does one search per
chunk instead of a million. `head` unregisters from its reader as soon as it has what it needs, and
the shell's `IOReader` now tells the read loop to stop when no listener is left instead of draining
the source into nothing (Windows ignores that return value and keeps reading until the last `Arc`
drops, as before). When the command finishes, its end of the pipe closes and the producer sees
EPIPE, which is how `yes | head -n 3` terminates; with the builtin `cat` that is 40 ms on a
million-line file in a debug build. Left out: `tail -f` (reported as unsupported), size suffixes
on `-c`, `-z`, and `head -c -N` through a pipe still buffers N bytes, as it must.

Files: `src/runtime/shell/builtin/head_tail.rs`, `src/runtime/shell/Builtin.rs`,
`src/runtime/shell/mod.rs`, `src/runtime/shell/IOReader.rs`, `docs/runtime/shell.mdx`,
`test/js/bun/shell/commands/head.test.ts`, `test/js/bun/shell/commands/tail.test.ts`,
`test/js/bun/shell/exec.test.ts`.

### 2026-08-27: `engines.bun` in package.json

A project could not say which version of bun it needs. `"engines": { "bun": ">=1.3.0" }` is the
field everyone already writes for that (oven-sh/bun#5846, open since 2023 with 109 upvotes;
yarnpkg/yarn#9214 is the bun team asking yarn to stop warning about it), but bun never read it: a
teammate on a stale bun got a confusing failure deep inside the code instead of being told what the
project expects. Now `bun install` (with `add`, `remove`, `update`, `link` and `ci`, everything
that installs) and `bun run <script>` compare the running version against the range and stop with
exit code 1 when it does not match:

```
error: this project requires bun >=1.3.0, but bun 1.2.23 is running
note: "engines" in /home/me/my-app/package.json sets the requirement
```

```json
{
  "engines": { "bun": ">=1.3.0" }
}
```

The check runs before anything is resolved, downloaded or written, so a failing `bun add` leaves
package.json and the lockfile untouched. For `bun install` it is the workspace root's package.json,
from whichever package the command runs in; for `bun run` (and the `bun <script>` shorthand) it is
the package.json the script comes from, and running a file directly is not affected. Only the
project's own package.json is checked: the `engines` of a dependency are ignored, as are the other
entries (`node`, `npm`), since bun is not node and its emulated node version says nothing useful.
The range is parsed by the same code as a dependency version, so `>=1.3`, `1.x`, `^1.3.0 || ^2`,
`*` and an empty string (no requirement) behave as with `Bun.semver.satisfies`; a value that has no
comparator at all (`"latest"`) is an error that names the file, instead of the silent pass that
parser gives it. The running version is the bare `major.minor.patch`, so a debug or canary build of
1.4.1 is 1.4.1, which is also what `Bun.version` reports. The error has no escape hatch: pnpm and
yarn fail on the root project's `engines` the same way, and the field is the project's own.

The implementation is one small module, `bun_install::engines`, that both commands call. The
install side reads the range where `install_with_manager` parses the root package.json, which
both of its paths do before the manifest fetches (`Package::parse_checking_engines`, the parse
that was there, with the check in it). The run side adds an `engines` map to the resolver's
`PackageJSON`, filled only when `scripts` are (the project's own package.json, not the thousands
in node_modules), and checks it when a script is found. Left for later: `devEngines`
(`{ "runtime": { "name": "bun", "version": ">=1.3", "onFail": "error" } }`), which needs a
decision about what `"name": "node"` should mean to bun, and a check in `bunx`.

Changed on 2026-09-26. The first version read the range from the tree that the package.json
cache keeps for the root package.json. `bun patch` in a workspace package edits that file and
gives the cache entry the new text, and the tree still points into the old one, which is freed.
AddressSanitizer found the read in six tests of `bun-patch.test.ts`. Those tests are the
regression test: they fail on the debug build without this change and pass with it.

Files: `src/install/engines.rs`, `src/install/lib.rs`,
`src/install/PackageManager/install_with_manager.rs`, `src/install/lockfile/Package.rs`,
`src/resolver/package_json.rs`, `src/runtime/cli/run_command.rs`, `docs/pm/cli/install.mdx`,
`docs/runtime/index.mdx`, `test/cli/install/bun-install.test.ts`,
`test/cli/install/bun-run.test.ts`.

### 2026-08-28: "did you mean" for `bun run` and `bun pm`

`bun run buidl` said `error: Script not found "buidl"` and nothing else, so the next step was
always `bun run` to list the scripts, or a look at package.json. npm, pnpm, yarn and cargo all
answer a typo with the name that was probably meant. Now bun does too:

```
$ bun run buidl
error: Script not found "buidl"
note: did you mean "bun run build"?

$ bun run Buil
error: Script not found "Buil"
note: did you mean "bun run build", "bun run build:watch" or "bun run build:server"?

$ bun instal
error: Script not found "instal"
note: did you mean "bun install"?

$ bun pm lsit
error: unknown command "lsit"
note: did you mean "bun pm ls"?
```

The candidates are what `bun run <name>` could have run: the `scripts` of the enclosing
package.json, the executables in every `node_modules/.bin` that `bun run` puts on `PATH` (the
current directory's and its ancestors', so `bun run eslnt` finds `eslint` from a subdirectory),
and, for the bare `bun <name>` form only, bun's own commands, since that is where `bun instal`
ends up. A name counts as close when the edit distance is at most one per three typed bytes
(at least one, so `tset` finds `test` and `typechek` finds `typecheck`), or when what was typed is
a prefix of it, which is how `bun run build` finds `build:client` when there is no plain `build`.
The distance is the optimal string alignment distance: insertions, deletions, substitutions and a
swap of two adjacent bytes, which is the typo people make most and which plain Levenshtein counts
as two; ASCII case is ignored, so `bun run Build` is pointed at `build`. The closest three are
listed, closest first and in the order they are defined on a tie, as `bun run <script>` rather
than a bare name because `bun build` would start the bundler. A command is matched through its
aliases too but always suggested by its name: `bun uninstal` points at `bun remove`, `bun pm lsit`
at `bun pm ls`. Words reserved for later (`deploy`, `login`) and the commands bun runs on itself
(`getcompletes`) are never suggested. `Module not found` (a path or a file with a JavaScript
extension) and `File not found` (any other extension) keep their messages, and `--if-present`
still exits quietly. `bun pm <typo>` still prints the `bun pm` help first, as it did, with the note
after the error line.

The list of bun's commands is not kept by hand. `Command::which`, which turned the first argument
into a `Tag` with a chain of forty string compares, now walks `ROOT_COMMANDS`, a table of name,
aliases and `Tag`, and the suggestions read that same table, so a new command is a new line in one
place. `bun pm` keeps its `if`/`else if` chain over the subcommand word and reads its candidates
from `SUBCOMMANDS`, a list of each word with the name `bun pm --help` shows for it. (Until
2026-10-15 the chain was a `PmSubcommand` enum with an exhaustive `match`; upstream then reworked
`bun pm`, and the rebase kept upstream's dispatch.) The selection and the note live in
`cli::did_you_mean` (`closest` takes any candidate type, a word accessor and a "same command"
predicate so an alias and its name count once), on top of `bun_core::strings::typo_distance`
(`bun audit fix` and `bun pm licenses` had hard-coded "did you mean" notes, and the
`strings::edit_distance` that came later with `bun lint` is plain Levenshtein and case-sensitive).
The `.bin` directories are listed with `bun_sys::iterate_dir`, skipping dotfiles
and, on Windows, folding the `.cmd`, `.ps1`, `.bunx`, `.exe` and `.bat` shims into the one name
they wrap. The whole thing runs only on the error path, after the exact lookups have failed.

Files: `src/bun_core/string/immutable.rs` (`typo_distance`), `src/runtime/cli/did_you_mean.rs`,
`src/runtime/cli/mod.rs` (`ROOT_COMMANDS`, `RootCommand`, `Command::which`),
`src/runtime/cli/run_command.rs` (`print_did_you_mean`), `src/runtime/cli/package_manager_command.rs`
(`SUBCOMMANDS`), `docs/runtime/index.mdx`, `docs/pm/cli/pm.mdx`, `test/cli/run/run_command.test.ts`,
`test/cli/install/bun-pm.test.ts`.

### 2026-08-29: `append: true` for `Bun.write()`, `BunFile.write()` and `BunFile.writer()`

Bun's file API could create, read, copy, stream and delete a file, but not add to one: `Bun.write`
always replaced the contents, and `Bun.file(path).writer()` started at offset 0. Appending is the
most common thing a script does with a log file, so every such script fell back to
`node:fs.appendFile` (oven-sh/bun#10473, open since 2024, plus #16768, #6559 and #5821 asking for
the same in three spellings; oven-sh/bun#25751 implemented it for the Zig tree and was closed as
stale when that tree went away). All three entry points now take `append: true`:

```ts
await Bun.write("app.log", `${new Date().toISOString()} started\n`, {
  append: true,
});
await Bun.write("all.log", Bun.file("today.log"), { append: true }); // file onto file
await Bun.write("events.ndjson", await fetch(url), { append: true }); // streamed body
await Bun.file("app.log").write("one more line\n", { append: true });

const log = Bun.file("app.log").writer({ append: true });
log.write("server started\n");
await log.end();
```

The file is opened `O_APPEND` instead of `O_TRUNC`, so the bytes land after whatever is there when
each write happens (two processes appending to the same log do not overwrite each other), and it is
created, with `createPath` and `mode` honoured, when it does not exist. Every input kind appends:
strings and buffers on both the main-thread fast path and the thread-pool `WriteFile` task, a `Blob`,
a `BunFile` (the copy takes a plain read/write loop, because `copy_file_range` and `sendfile` reject
an append descriptor, `fcopyfile` writes from offset 0 and `clonefile` replaces the file), a
`Response`/`Request` whether its body is already in memory or still streaming, and a bare
`ReadableStream`. Nothing to append (`""`, an empty `Blob`) creates the file and otherwise leaves it
alone, where the default mode truncates it. A file descriptor destination keeps writing at its own
position and is never truncated; open it with `"a"` to append through it. S3 objects cannot be
appended to, so `append: true` on an `S3File`, or on `Bun.s3.write()`, is a `TypeError` rather than a
silent overwrite. `append` must be a boolean.

Three pre-existing optimizations had to step aside in append mode: the `fallocate` that the
`WriteFile` task and the file copier issue from offset 0 would have extended the file with zeros
before the appended bytes; the clone/copy syscalls above; and the copier's use of the destination's
known size as a bound on the copy, which would have cut an append short once `file.size` had been
read. On Windows the writer and the copier open the destination `O_APPEND` too, which `bun_sys`
opens as a kernel-enforced append (`FILE_APPEND_DATA` without `FILE_WRITE_DATA`), the copier skips
`CopyFileW`, and it caps the copy at the source's starting size as the POSIX copier does, so a
file appended onto itself is doubled instead of growing until the disk is full. The Windows half was
ported on 2026-12-02 to the file jobs that replaced libuv upstream (oven-sh/bun#49254). The port is
type-checked for Windows and has not been run there.

Files: `src/runtime/webcore/Blob.rs` (options, fast paths, empty source, S3 check), `src/runtime/webcore/FileSink.rs`
(`Options::append`), `src/runtime/webcore/blob/write_file.rs` (`WriteFile`), `src/runtime/webcore/blob/copy_file.rs`
(`CopyFile`), `src/runtime/webcore/blob/windows/write_file.rs`, `src/runtime/webcore/blob/windows/copy_file.rs`,
`src/runtime/webcore/S3Client.rs`, `src/runtime/webcore/S3File.rs`, `packages/bun-types/bun.d.ts`,
`docs/runtime/file-io.mdx`, `docs/guides/write-file/append.mdx`, `test/js/bun/io/bun-write.test.js`,
`test/js/bun/util/filesink.test.ts`, `test/integration/bun-types/fixture/globals.ts`,
`test/integration/bun-types/bun-types.test.ts` (a pinned diagnostic moved four lines).

### 2026-08-30: `Bun.semver.inc()`, `maxSatisfying()` and `minSatisfying()`

`Bun.semver` could compare versions, match them against ranges and, since day one, take them
apart, but it could not produce one. The two things a release script or a registry tool does with
semver beyond that are "bump this version" and "which of these versions is the best match for this
range", and for both people still install `semver` from npm next to a runtime that has a semver
engine built in. Today adds the three `node-semver` functions that cover them, with `node-semver`'s
exact semantics, so `semver.inc`, `semver.maxSatisfying` and `semver.minSatisfying` can be replaced
one for one.

```ts
const { semver } = Bun;

semver.inc("1.2.3", "minor"); // "1.3.0"
semver.inc("1.2.3", "prerelease", "beta"); // "1.2.4-beta.0"
semver.inc("1.2.4-beta.0", "prerelease"); // "1.2.4-beta.1"
semver.inc("1.2.4-beta.1", "patch"); // "1.2.4", the release of that prerelease
semver.inc("1.2.3", "premajor", "rc", "1"); // "2.0.0-rc.1"
semver.inc("1.2.4-beta.1", "release"); // "1.2.4"

semver.maxSatisfying(["1.2.3", "1.3.0", "1.4.0-beta.1", "2.0.0"], "^1.0.0"); // "1.3.0"
semver.maxSatisfying(Object.keys(packument.versions), "^1.2.0"); // what `bun add pkg@^1.2.0` would pick
semver.minSatisfying(["1.2.3", "1.3.0", "2.0.0"], "^1.0.0"); // "1.2.3"
```

`inc(version, release, identifier?, identifierBase?)` takes the eight `node-semver` release types
(`major`, `minor`, `patch`, `premajor`, `preminor`, `prepatch`, `prerelease`, `release`) and
follows `node-semver`'s rules to the letter, which are less obvious than they look: `major`,
`minor` and `patch` on a prerelease of the next release land on that release (`2.0.0-rc.0` →
`2.0.0`, not `3.0.0`); `prerelease` counts up the last numeric identifier, wherever it sits
(`1.2.3-alpha.9.beta` → `1.2.3-alpha.10.beta`), starts one when there is none, and with an
identifier keeps the tag only when it already has that name (`beta.1` → `beta.2` for `beta`, →
`rc.0` for `rc`); `identifierBase` is `"0"`, `"1"` or `false` for a tag with no number; `release`
drops the tag and is `null` on a version that has none. Build metadata is dropped, as
`node-semver` does. The result is `null` for anything that is not a complete version, for an
identifier that is not a valid prerelease identifier, and for a prerelease that would come out
empty. Unlike `node-semver`, an unknown release type or a non-string identifier is a `TypeError`
rather than `null`, since that is a typo and not data, and that is how the rest of `Bun.*`
validates arguments. The whole of `node-semver`'s `increments.js` fixture (minus its loose-mode
rows) runs as a test table. The one place this deliberately differs from `bun pm version` is the
CLI's own bump rules, which its tests pin (`1.0.3-alpha.1` → `1.0.4` for `patch`, `1.0.0-alpha` →
`1.0.0-alpha.1` for `prerelease`); `Bun.semver.inc` is the library function JavaScript code expects,
and the CLI was left as it is.

`maxSatisfying(versions, range)` and `minSatisfying(versions, range)` parse the range once, skip
entries that are not complete versions (and entries that are not strings), decide each candidate
exactly as `satisfies()` does, so the prerelease rule is the same one `bun install` uses, and return
the winning entry as it was given (`"v1.2.3"` stays `"v1.2.3"`), first one on a tie; build metadata
does not order. A range with no comparator in it (`"latest"`, `"nope"`) yields `null`, where
`satisfies()` has always treated such a string as `*` (a pre-existing quirk that was left alone,
and that `engines.bun` already works around). A test checks the two against `satisfies()` and
`order()` over 200 versions and nine ranges.

The increment itself lives in the `bun_semver` crate (`inc.rs`), on the parsed `Version` the
lockfile and `bun install` use, so it can be reused from Rust; the JS layer in `SemverObject.rs`
only validates arguments, and `parse()`, `inc()` and the two searches now share one "is this a
complete version" check. While testing, the version parser turned out to reject a bare version
followed by a newline or tab (`"1.2.3\n"` is "Invalid SemVer" to `order()`, while `"1.2.3 "` and
`"1.2.3-rc.1\n"` are fine); that is upstream behaviour and was reported separately rather than fixed
here.

Files: `src/semver/inc.rs`, `src/semver/lib.rs`, `src/semver_jsc/SemverObject.rs`,
`packages/bun-types/bun.d.ts`, `docs/runtime/semver.mdx`, `test/cli/install/semver.test.ts`,
`test/integration/bun-types/fixture/bun.ts`.

### 2026-09-01: `EventSource`

Bun can serve server-sent events (the docs have a guide for it) but could not consume them:
`EventSource`, the web API for that, was not defined. bun-types has declared the global since 2023,
so `new EventSource(url)` type-checked and then threw `ReferenceError` at runtime. A native
implementation landed in 2023 (oven-sh/bun#3074, a hand-written HTTP/1.1 client over `Bun.connect`),
never became reachable and was removed in oven-sh/bun#14421 as "doesn't work anyway";
oven-sh/bun#8474 asks for it to come back. Streaming APIs (LLM token streams, deployment logs,
realtime databases) are mostly SSE, and Node has had `EventSource` since 22.3 (behind
`--experimental-eventsource`). `EventSource` is now a global, per the HTML spec and built on `fetch`:

```ts
const events = new EventSource("http://localhost:3000/events");
events.onopen = () => console.log("connected");
events.onmessage = event => console.log(event.data, event.lastEventId);
events.addEventListener("alert", event => console.log("alert:", event.data));
events.onerror = () => {
  if (events.readyState === EventSource.CLOSED)
    console.log("the server refused the stream");
};
events.close();

// Bun extension, like `new WebSocket(url, { headers })`:
new EventSource(url, { headers: { Authorization: `Bearer ${token}` } });
```

The request is a `GET` with `Accept: text/event-stream`. A `200` with a `text/event-stream` content
type (parameters allowed) opens the connection; any other status or type fails it, which is the spec's
"fail the connection": one `error` event, `readyState` `CLOSED`, no retry (a `404` is not retried every
three seconds). A network error or the server ending the stream "reestablishes the connection": an
`error` event with `readyState` `CONNECTING`, then a new request after the reconnection time, 3 seconds
unless the server sent `retry: <ms>`, carrying `Last-Event-ID` when an event with an `id` has been
received. The stream parser follows the spec's field rules: `data` lines join with `\n`, `event` sets
the type, `id` sets the last event ID (ignored when it contains NUL, a bare `id` resets it, a block with
only an `id` updates it without dispatching), `retry` must be ASCII digits, `:` lines are comments, a
single space after the colon is dropped, lines end at CRLF, LF or CR, and a leading byte order mark is
skipped. A CR that ends a chunk and the LF that starts the next count as one line ending; a UTF-8
sequence split across chunks is decoded whole (`TextDecoder` in stream mode). `close()` aborts the
fetch, so the server's `ReadableStream` is cancelled, and it clears the retry timer, so a closed
`EventSource` does not keep the process alive. `MessageEvent.origin` is the origin of the response URL
after redirects, `withCredentials` is stored and does nothing (Bun has no cookie jar), and the
constructor throws a `SyntaxError` `DOMException` for an invalid URL or a scheme other than `http:` and
`https:`, where browsers would fail asynchronously and retry forever. The `headers` option is the same
extension Bun's `WebSocket` client has; `Accept` is always forced and `Last-Event-ID` from the caller
is sent until the server supplies an id. The class is a TypeScript builtin (`src/js/internal/event_source.ts`)
and `undici.EventSource` (previously a stub that did nothing) is the same class.

The global is a custom getter that evaluates the module on first access, not an entry in the global
object's static property table. The static table is reified in places where JavaScriptCore cannot run
JavaScript (the debug build aborts), which is why the 2023 implementation stopped working once
oven-sh/bun#5355 moved it into that table: its callback ran JavaScript and came back `undefined`.
While testing, a pre-existing bug turned up and was reported
separately rather than fixed here: a `Request` handed to a `Bun.serve` handler loses its `url` and
`headers` once the response has completed, unless they were read inside the handler.

Files: `src/js/internal/event_source.ts`, `src/jsc/bindings/ZigGlobalObject.cpp` (`getEventSourceConstructor`),
`src/js/thirdparty/undici.js`, `packages/bun-types/globals.d.ts` (`EventSourceInit.headers`, the
constructor type), `packages/bun-types/bun.d.ts` (drops the never-implemented `ref()`/`unref()`),
`docs/guides/http/sse.mdx`, `docs/runtime/web-apis.mdx`, `docs/runtime/bun-apis.mdx`,
`test/js/web/eventsource/eventsource.test.ts`, `test/integration/bun-types/fixture/globals.ts`.

### 2026-09-04: response compression for `Bun.serve`

`Bun.serve` sent every response uncompressed. A JSON API or an HTML page went over the wire at several
times its compressed size, and the ways around that were a reverse proxy in front (Caddy, nginx) or a
middleware that redoes content negotiation on top of `Bun.gzipSync`. oven-sh/bun#2726 asks for this and
has been open since 2023, and `RequestContext` carried a comment that asked for built-in compression for
as long. `Deno.serve` compresses by default. In bun it is opt-in, through a `compress` option:

```ts
Bun.serve({
  compress: true,
  routes: { "/": homepage },
  fetch: () => Response.json(report),
});

// The encodings to use, in order of preference, and the smallest body to encode.
Bun.serve({ compress: { encodings: ["br", "gzip"], threshold: 256 }, fetch });
```

The server uses the configured encoding that the request's `Accept-Encoding` gives the highest `q`
value, and a tie goes to the one that comes first in the configuration. Browsers send no `q` values, so
in practice the configured order decides. The parser follows RFC 9110 §12.5.3: a coding with `q=0` is
refused, `*` gives its weight to every coding that the header does not name, tokens are
case-insensitive, and `x-gzip` means `gzip`. The default order is `zstd`, `br`, `gzip`. `deflate` (the
zlib format, which is what HTTP means by it) is available but not in the default list. The levels suit
compression per request: zstd 3, brotli 4, gzip 6 through libdeflate. On a 38 KB JSON body zstd takes
0.06 ms and brotli 0.2 ms, and both come out at 5 to 6% of the original. On source text the three land
near 26%.

Bodies that are in memory are compressed: strings, buffers, `Blob`s, `Response.json()`, the responses
of `error()`, and static routes. A response goes out as it is when its body is a `Bun.file()`, a file
route, or a `ReadableStream` that still produces data, when the body is smaller than the threshold (1024
bytes by default) or does not get smaller, when the response already has a `Content-Encoding`, a
`Content-Range` or status 206, when its `Cache-Control` has `no-transform`, and when its type does not
compress. A stream whose data is already in memory, such as `blob.stream()`, is compressed like a buffer.
Text (but not `text/event-stream`), JSON, JavaScript, XML, WebAssembly, SVG and the other `+json` and
`+xml` types compress, and so do TrueType and OpenType fonts and BMP and ICO images. Other images, audio,
video, archives and WOFF fonts are compressed already.

A compressed response carries `Content-Encoding`, the compressed `Content-Length`, a `Vary` that
includes `Accept-Encoding` (merged into the handler's own `Vary`), and a weak `ETag` in place of a
strong one, because the bytes differ from the original (RFC 9110 §8.8.3). nginx does the same. Bun
compares `If-None-Match` for static routes, where the weak form matches. A `fetch` handler that compares
`If-None-Match` with `===` gets the weak form back from clients, so the docs tell it to drop the `W/`
first. A response that qualifies but goes out unencoded, because the request accepts none of the
encodings, carries the `Vary` too, so a shared cache keeps the variants apart. HEAD gets the headers
that GET gets, compressed length included. `server.reload()` applies a `compress` option and keeps the
current setting without one, as it does for `fetch` and `error`.

A static route is compressed once per encoding, on the first request that asks for that encoding, and
the result is kept. The encoded copy is a static route of its own, with its own body, headers and count
of responses in flight, so backpressure, HEAD and aborted requests take the paths they always took.
Conditional requests are evaluated on the original route. The `304` then carries the `ETag` and `Vary`
of the response that a 200 would be, which is the weak `ETag` for a request that gets an encoded copy
(RFC 9110 §15.4.5), and no `Content-Encoding`, since it has no content. An HTML import that `Bun.serve`
bundles in production is a set of static routes, so its page and its JavaScript and CSS chunks are
compressed as well. That includes the first requests, which wait for the bundle: each keeps the
encoding picked from its `Accept-Encoding`. The files that `bun build` writes are file routes and are
sent as they are. A route works out whether it can be compressed on its first request with `compress`
on, so a server without the option does no extra work.

Two details of the dynamic path. The encoding is picked when the request context is created, and only
when `compress` is on, because the uWS request is gone once a handler awaits. That costs the context one
byte. `render_metadata` negotiates after it knows the content type and before it writes headers, swaps
the body for the encoded bytes, and keeps the original body until it returns, because a `File` body's
name still sets `Content-Disposition`. The `Vary` and `ETag` that it replaces are removed from the
response's headers and written again, so nothing on that path can throw.

Left for later: streaming compression for `ReadableStream` bodies (server-sent events and React's
`renderToReadableStream`), `Bun.file()` bodies and file routes, a `level` option, and precompressed
`.br` and `.gz` files for directory routes. A pre-existing bug turned up on the way and was reported
separately rather than fixed here: a HEAD response has no `Date` header.

Files: `src/runtime/server/Compression.rs` (the option, `Accept-Encoding`, the encoders),
`src/runtime/server/RequestContext.rs` (`negotiate_encoding`, `render_metadata`, HEAD),
`src/runtime/server/StaticRoute.rs` (`Compressible`, `for_encoding`, 304 headers),
`src/runtime/server/HTMLBundle.rs` (pending responses), `src/runtime/server/ServerConfig.rs`,
`src/runtime/server/server_body.rs` (reload), `src/runtime/server/mod.rs`, `packages/bun-types/serve.d.ts`,
`docs/runtime/http/server.mdx`, `test/js/bun/http/bun-serve-compress.test.ts`,
`test/integration/bun-types/fixture/serve-types.test.ts`.

### 2026-09-05: `bun test --last-failed`

After a run with failures, the next thing anyone does is rerun the failures. Until now that meant
reading the file names out of the summary and typing them back as filters. `--last-failed` runs
only the test files that failed in the previous run, the way pytest's `--lf` and Playwright's
`--last-failed` do:

```sh
bun test
# 3 pass, 2 fail across 12 files

bun test --last-failed
# --last-failed: running 2/12 test files
```

A file counts as failed when a test in it fails, when it throws outside of any test (at load, in a
`describe` body, between tests), or when its `--parallel` worker crashes. Every run updates the
record for the files it ran: a file that fails is added, a file that passes is removed, and a file
the run did not reach keeps its entry. So `--last-failed` after `--bail`, a path filter or a shard
still knows about the failures that were not rerun, and running `--last-failed` until everything
passes empties the set, at which point it says so and exits 0. A deleted test file is forgotten. A
`--bail` exit records the file it stopped in before it goes. `--dry-run` leaves the record alone,
since nothing passes or fails, and `--parallel` workers leave the recording to the coordinator.
The filter runs before `--shard`, so a shard of the failed files is a shard of the failed files.

The record lives in Bun's user cache directory, next to the transpiler cache, as
`@test@/last-failed-<hash of the project root>.json`, so nothing is written into the project and
no `node_modules` is needed. The cache-directory lookup that the transpiler cache had inline
(`$XDG_CACHE_HOME/bun`, `~/Library/Caches/bun` on macOS, else `~/.bun/install/cache`) is now a
shared `user_cache_dir(leaf)`; the leaf is spelled so it cannot collide with a package name in the
install cache. A project whose runs never fail never gets a record. The file is written atomically
through a temp file and rename, like the `--timings` table.

The name follows `--rerun-each`, `--only-failures` (which only changes what is printed) and the two
tools above; Jest's `--onlyFailures` would have clashed with the existing flag.

Files: `src/runtime/cli/test/LastFailed.rs`, `src/runtime/cli/test_command.rs`,
`src/runtime/cli/test/parallel/Coordinator.rs`, `src/runtime/cli/test/parallel/runner.rs`,
`src/runtime/cli/Arguments.rs`, `src/options_types/context.rs`, `src/runtime/cli/mod.rs`,
`src/jsc/RuntimeTranspilerCache.rs` (`user_cache_dir`), `docs/test/discovery.mdx`,
`test/cli/test/test-last-failed.test.ts`.

### 2026-09-06: `sort` and `uniq` shell builtins

After `wc`, `head` and `tail`, the next two commands a script pipes into are `sort` and `uniq`, and
`sort | uniq -c | sort -rn` is the pipeline everyone writes to count things. Neither was a builtin,
so those pipelines only worked where coreutils happened to be installed, which on Windows is usually
nowhere. Both are now builtins on every platform, and both follow GNU coreutils byte for byte in every
case a 500-run fuzz against the real tools could find (random lines, random flag combinations, exit
codes included).

`sort` takes `-r`, `-n`, `-f`, `-u`, `-s`, `-b`, `-z`, `-c`, `-o FILE`, `-t CHAR` and `-k` with the
full `F[.C][OPTS][,G[.C][OPTS]]` key syntax, plus the long spellings. `-n` reads a number as GNU
does (leading blanks, a sign, digits, a fraction; a line with no number is 0), compares the digit
strings instead of converting to a float, so nothing overflows or rounds, and ties fall back to a
byte comparison of the whole line unless `-s` or `-u` is given. A key with its own letters (`-k2,2nr`)
ignores the global options, as in GNU. `-u` keeps the first of a run of equal keys in input order.
`-o` can name an input file, because everything is read before the output is opened. `-c` prints
`sort: file:N: disorder: line` and exits 1. `uniq` takes `-c`, `-d`, `-D`, `-u`, `-i`, `-f N`, `-s N`,
`-w N`, `-z`, the historical `-N`, the long spellings, and an output file as its second operand. The
three output switches combine the way GNU's do, so `-du` prints nothing and `-Du` only the later
copies. A last line without a newline gets one, and two files are not joined at a missing newline.

```ts
await $`sort -u names.txt`;
await $`sort -t, -k2 -n data.csv | head -n 10`;
const top = await $`sort visitors.txt | uniq -c | sort -rn | head -n 5`.text();
await $`sort -o deps.txt deps.txt`; // in place
if ((await $`sort -c CHANGELOG-versions.txt`.nothrow()).exitCode !== 0) {
  /* not sorted */
}
```

The two share one module, `sort_uniq.rs`, because they share their shape: read every input to the
end (stdin, `-`, or file operands, through the same `IOReader` the other readers use), rearrange the
lines in memory, write once. A `Program` enum holds the options of whichever command is running and
turns the input into the output; the state machine around it is the one `wc` uses, with the error
messages and exit codes of each command (`sort` exits 2 on an unreadable file or a usage error,
`uniq` 1, as the real ones do). Unreadable operands are reported and skipped, and the rest are still
sorted. Left out: `sort -h`, `-V`, `-R`, `-M`, `-g` and `-m` (reported as unsupported), `uniq --group`,
and caching the parsed numeric key per line, which would make `sort -n` on a million lines about three
times faster than it is today (the output is still identical to GNU's on that input).

While running clippy over the stack, yesterday's `--last-failed` patch had a `disallowed_methods`
hit (`Output::warn` instead of the `warn!` macro); that commit was amended.

Files: `src/runtime/shell/builtin/sort_uniq.rs`, `src/runtime/shell/builtin/arg_parser.rs` (the
option walker, a file of its own since 2026-11-15 so that another builtin can use it without this
one), `src/runtime/shell/Builtin.rs`, `src/runtime/shell/mod.rs`, `src/runtime/shell/IOReader.rs`,
`docs/runtime/shell.mdx`, `test/js/bun/shell/commands/sort.test.ts`,
`test/js/bun/shell/commands/uniq.test.ts`, `test/js/bun/shell/exec.test.ts`.

### 2026-09-09: `%c` styling in `console.log()`

In browsers, `console.log("%cDone", "color: green; font-weight: bold")` prints a bold green
"Done". Deno does the same in a terminal. Node.js swallows the CSS argument and prints plain text,
and so did Bun: the formatter parsed the `%c`, took its argument off the list, and hit a
`// TODO: Implement %c`. Now, when the stream has colors on, the CSS is rendered as one SGR escape
sequence, so the one-liner everybody tries before reaching for chalk just works, and code shared
with the browser keeps its colors:

```ts
console.log("%cReady%c in %dms", "color: green; font-weight: bold", "", 120);
console.log(
  "%c DEPRECATED %c use open() instead",
  "background-color: #c0392b; color: white",
  "",
);
console.error("%cconfig file not found", "text-decoration: underline");
```

The properties a terminal can show are mapped: `color` and `background-color` (or a `background`
that is just a color), `font-weight: bold` (or `bolder`, or 600 and up), `font-style: italic`, and
`text-decoration`/`text-decoration-line` with `underline`, `line-through` and `overline`. Everything
else (`font-size`, `padding`, `border`, ...) is ignored, as are values that do not parse, and
within one `%c` a later declaration overrides an earlier one, `!important` or not, as CSS would
have it. Color values go through the CSS parser that `Bun.color()` and the bundler use, so named
colors, hex, `rgb()`/`hsl()`/`hwb()` in both syntaxes, `lab()`/`oklch()` and `color(display-p3 ...)`
all work, and they come out as 24-bit, 256-color or 16-color codes depending on what the terminal
supports (`COLORTERM`, `TERM`, `FORCE_COLOR=1/2/3`), which is the choice `Bun.color(x, "ansi")`
already makes. `transparent`, `inherit`, `initial` and `currentcolor` select the terminal's default.

Each `%c` starts from the default style rather than adding to the previous one, which is what
browsers do, so `%c` with an empty string switches styling off. The style ends where the format
string ends: a reset is written before the remaining arguments, the way Deno does it. A `%o`, `%O`
or non-string `%s` substitution inside a styled run prints its own colors and resets, so the `%c`
sequence is written again after it and the text that follows stays styled. With colors off (not a
TTY, `NO_COLOR`, `FORCE_COLOR=0`) nothing changes: the argument is consumed and nothing is printed
for it. Only string arguments are read as CSS; anything else clears the style instead of getting a
`toString()` call that would only happen on a TTY.

The xterm palette matching that `Bun.color()` had privately (tmux's cube-or-grey-ramp pick, and
the 256-to-16 table) moved to `bun_core::output` next to `ColorDepth`, as `ansi_palette` plus a
`ColorDepth::write_sgr_color()` that both callers now use; `Bun.color()`'s `ansi*` outputs are
byte-for-byte unchanged (its 1000-case test file agrees).

Files: `src/jsc/ConsoleStyle.rs` (CSS subset to SGR), `src/jsc/ConsoleObject.rs`
(`write_with_formatting`), `src/bun_core/output.rs` (`ansi_palette`, `write_sgr_color`),
`src/css_jsc/color_js.rs`, `src/css/values/color.rs` and `src/css/css_parser.rs` (two helpers made
public), `src/jsc/Cargo.toml`, `docs/runtime/console.mdx`, `test/js/web/console/console-log.test.ts`.

### 2026-09-10: `with { type: "bytes" }` imports and the `bytes` loader

Getting the bytes of a file that ships with the code took a different dance in every environment:
`Bun.file(new URL("./model.onnx", import.meta.url)).bytes()` in Bun, `fs.readFileSync` in Node,
`fetch` in a browser bundle, and none of them survives `bun build` moving the file, or `--compile`
putting it inside the executable, without more glue. The TC39 [Import Bytes](https://github.com/tc39/proposal-import-bytes)
proposal (stage 2.7) settles the syntax: `import bytes from "./photo.png" with { type: "bytes" }`
gives a `Uint8Array`, the way `type: "json"` gives an object. Deno ships it behind a flag, esbuild
has had the same thing as its `binary` loader for years, and in Bun the attribute silently fell
through to the `file` loader and produced a path string (oven-sh/bun#20824). Now it is a loader of its
own, in the runtime, in `bun build` for every target, in `bun build --compile` and in the dev server:

```ts
import wasm from "./add.wasm" with { type: "bytes" };
import font from "./Inter.ttf" with { type: "bytes" };

const { instance } = await WebAssembly.instantiate(wasm);
console.log(font.byteLength, font instanceof Uint8Array); // 310252 true

const { default: model } = await import("./model.onnx", {
  with: { type: "bytes" },
});
```

The default export is the only export (a named import is the usual error, `The "bytes" loader only
supports the "default" import`), every import of one file shares one `Uint8Array`, and the extension
does not matter; `--loader .bin:bytes`, `[loader]` in bunfig.toml and `loader: { ".bin": "bytes" }` in
`Bun.build` apply it by extension, and a `Bun.build` plugin can return `{ contents: uint8array,
loader: "bytes" }` to generate binary modules. With TypeScript 7.1 the import is typed
`Uint8Array<ArrayBuffer>` through the same `declare module "*" with { type }` table that types
`text` and `sqlite` imports. What happens underneath depends on where the module runs:

- In the runtime the file is read when the module is first imported and the array adopts the
  buffer it was read into; `require()` works as for any other module. `bun --watch` and `--hot`
  watch the file like any other import.
- `bun build` inlines the contents as base64 and wraps them in a new runtime helper, so the output is
  `var font_default = __toBytes("AAEAAA...")`, decoded once when the module is evaluated. The bytes
  are the file's, exactly: the bundler's shared reader strips a UTF-8 byte order mark and re-encodes
  UTF-16, which is right for source text, so bytes modules read the file themselves (the `file`
  loader's copies go through that reader too and are not exact; reported separately). `__toBytes`
  calls `Uint8Array.fromBase64` where the engine has it (Bun, current Node and browsers) and falls
  back to a small table decoder (esbuild's) elsewhere, so `--target=node` output still runs on older
  Node LTS lines and a browser bundle on last year's browsers. With `--splitting` the helper is imported across chunks like
  any other runtime function; with `--minify` it all shrinks as usual; an unused bytes import is
  dropped with its base64. A dynamic `import()` without `--splitting`, or a `require()`, gives the
  module the CommonJS shape and ESM importers read it through `__toESM`, which defined one getter
  per own property of `module.exports`, that is one per byte; it now skips typed arrays, which have
  nothing to import by name (a CommonJS module that exports a `Buffer` benefits the same way). One
  base64 copy serves both the module and a CSS `url()` that points at the file, which becomes a
  `data:` URL as it does for the text loader.
- `bun build --compile` embeds the file in the executable as it is, next to `type: "file"` assets,
  and the module becomes `require("/$bunfs/...")`, which the module loader answers with a
  `Uint8Array` over a copy of the section bytes. No base64 in the binary, nothing decoded at
  startup, and `--bytecode` works since the `require` prints per output format. The copy is
  deliberate: a `Uint8Array` is writable and the section is shared (and handed out elsewhere as
  Latin-1 strings and `Blob`s). Once JavaScriptCore has immutable `ArrayBuffer`s, which the proposal
  specifies anyway, this can become a zero-copy view. Like text modules, bytes modules keep their
  `[name]-[hash]` asset path regardless of `--asset-naming` and stay out of `Bun.embeddedFiles`.
- The dev server prints lazy-export modules itself (`hmr.cjs.exports = ...`) and its chunks never
  link the bundler runtime, so there the parse step emits `hmr.require("bun:wrap").__toBytes("...")`
  and the HMR runtime's synthetic `bun:wrap` module gained `__toBytes`.
- Added on 2026-11-30, with the `dataurl` and `base64` loaders, which read their bytes through the
  same function (`raw_module_bytes` in `src/runtime/jsc_hooks.rs`). A runtime plugin (`Bun.plugin`)
  can answer `onLoad` with `loader: "bytes"`, for `contents` that is a string or a `Uint8Array`.
  The gate in `src/jsc/bindings/ModuleLoader.cpp` refused the name before. A `data:` specifier
  that is imported `with { type: "bytes" }` gives the bytes of its body, where the runtime looked
  for a file of that name. A body that cannot be decoded is an error of the import. A suffix goes
  before a map that names the loader: with `--loader .bin:bytes`, `./a.bin?inline` is what
  `?inline` gives for a file. The docs said that no extension names the loader, where `.bytes`
  does.

The loader is `Loader::Bytes = 22` (`api::Loader::bytes = 23`, `BUN_LOADER_BYTES` for native
plugins) and joins `text` in every table that lists loaders: printer (`with { type: "bytes" }` is
preserved by `--no-bundle`), metafile, CSS imports, `Bun.Transpiler` (rejected, there is no source
text to produce), the parallel test runner's loader names. Like `.text`, `.file` and `.sqlite`, a
`.bytes` extension now selects the loader of the same name. The
bundler's lazy-export path needed no new machinery: the parse task produces the base64
`E::String` and `generate_code_for_lazy_export` wraps it in the call and registers the runtime
import on whichever part ends up holding it, exactly as it already does for `__require` around
embedded `.node` and SQLite files. esbuild's `dataurl` and `base64` loaders, which Bun accepts by
name and silently compiles to an empty module (the bundler docs even use `dataurl` in an example),
are the obvious follow-up and would reuse all of this. While writing the plugin test a pre-existing
bug turned up and was reported separately rather than fixed here: a `Bun.build` plugin's `onLoad`
sees `args.loader` from the file extension and, when it returns no `loader`, the import attribute's
loader is ignored, so `with { type: "text" }` plus a contents-only plugin fails to parse.

The fork's bun-types workflow went red today for a reason outside the stack: the types fixture
installs `@types/node@latest`, and today's release breaks eight of bun-types' own fixture checks
upstream as well (`fs/promises` `exists`, `TextEncoderEncodeIntoResult`, `TLSSocket`, ...). One
ninth diagnostic was soup's: the 2026-09-01 `EventSource` fixture assigned `events.onerror = null`,
and the `undici-types` that the new `@types/node` pulls in types that handler as non-nullable. That
commit's fixture now assigns a function; the rest clears up when upstream catches up with
`@types/node`.

Files: `src/ast/loader.rs`, `src/options_types/schema.rs`, `src/options_types/bundle_enums.rs`,
`src/codegen/replacements.ts`, `packages/bun-native-bundler-plugin-api/bundler_plugin.h`,
`src/runtime.js` (`__toBytes`), `src/bundler/ParseTask.rs`, `src/bundler/bundle_v2.rs`,
`src/bundler/linker_context/generateCodeForLazyExport.rs`, `src/bundler/linker_context/MetafileBuilder.rs`,
`src/bundler/LinkerContext.rs`, `src/bundler/transpiler.rs`, `src/bundler_jsc/options_jsc.rs`,
`src/js_parser/p.rs`, `src/js_printer/lib.rs`, `src/runtime/jsc_hooks.rs` (`bytes_module_value`, the
standalone-graph fetch), `src/standalone_graph/StandaloneModuleGraph.rs`, `src/runtime/bake/hmr-module.ts`,
`src/runtime/bake/bake.private.d.ts`, `src/runtime/cli/test/parallel/runner.rs`, `packages/bun-types/bun.d.ts`,
`packages/bun-types/ts7.1/import-attributes.d.ts`, `docs/bundler/loaders.mdx`, `docs/runtime/file-types.mdx`,
`docs/bundler/executables.mdx`, `docs/bundler/esbuild.mdx`, `docs/bundler/index.mdx`, `docs/bundler/plugins.mdx`,
`docs/runtime/plugins.mdx`, `test/js/bun/util/bytes-loader.test.ts`, `test/bundler/bundler_loader.test.ts`,
`test/bundler/bundler_compile.test.ts`, `test/bundler/bundler_plugin.test.ts`, `test/bake/dev/bundle.test.ts`,
`test/bundler/expectBundled.ts`, `test/js/bun/transpiler/transpiler-unsupported-loader.test.ts`,
`test/integration/bun-types/fixture/ts7.1/import-attributes.ts`.

### 2026-09-11: `publishConfig` overrides in `bun pm pack` and `bun publish`

A library in a monorepo wants two different `package.json`s. While it is developed, `main`, `types`
and `exports` should point at the TypeScript sources, so the other workspaces, the editor and
`bun --hot` see a change without a build. Once published they have to point at `dist/`, because
that is all the tarball contains. pnpm and yarn solve this with `publishConfig`: an entry there
that is named after a manifest field replaces that field in the published `package.json`. bun read
only `tag` and `access` from `publishConfig`, so a package written this way was published pointing
at `./src/index.ts`, a file that is not even in the tarball (oven-sh/bun#19205; a community PR for it
was closed unmerged). Now `bun pm pack` and `bun publish` apply the overrides:

```json
{
  "name": "@acme/ui",
  "version": "1.0.0",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "bin": "./src/cli.ts",
  "files": ["dist"],
  "publishConfig": {
    "access": "public",
    "main": "./dist/index.js",
    "types": "./dist/index.d.ts",
    "exports": {
      ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" }
    },
    "bin": "./dist/cli.js"
  }
}
```

```sh
bun pm pack && tar -xzOf acme-ui-1.0.0.tgz package/package.json
# {
#   "name": "@acme/ui",
#   "version": "1.0.0",
#   "main": "./dist/index.js",
#   "types": "./dist/index.d.ts",
#   "exports": { ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } },
#   "bin": "./dist/cli.js",
#   "files": ["dist"],
#   "publishConfig": { "access": "public" }
# }
```

The fields are pnpm's list, which contains yarn's: `bin`, `main`, `module`, `browser`, `exports`,
`imports`, `type`, `types`, `typings`, `typesVersions`, `esnext`, `es2015`, `unpkg`, `umd:main`,
`os`, `cpu` and `libc`. The semantics are pnpm's too, so a package gets the same manifest from
either tool: the value replaces the top-level field where it stands, or is appended when there is
none (in `publishConfig` order), the entry moves out of `publishConfig`, and a `publishConfig` that
ends up empty is dropped. Anything else in `publishConfig` (`access`, `tag`, `registry`,
`directory`, ...) stays put and overrides nothing, so `name`, `version`, `scripts`, `dependencies`
and `files` cannot be swapped at publish time. A `publishConfig` that is not an object is ignored.
The `package.json` on disk is only read.

An overriding `bin` is a real `bin`: the file list is computed from the edited manifest, so
`./dist/cli.js` above is packed even when `files` would not match it and gets its executable bit,
and `./src/cli.ts` is no longer pulled in as a bin. The overrides are applied after `prepack` and
`prepare` have run (they may rewrite `package.json`, and pack re-reads it), and `bun publish` builds
the registry metadata from the same edited tree, so `versions[v].main`/`exports`/`bin` in the
packument agree with the tarball. Publishing an existing tarball (`bun publish ./pkg.tgz`) leaves
its `package.json` alone, as before.

The implementation is one function, `apply_publish_config_overrides`, called from
`edit_root_package_json`, which is where pack already rewrites `workspace:` and `catalog:` versions
and whose tree both the tarball and `normalized_package` print. `published_files` reads a copy of
the manifest with the same overrides applied. A workspace that is packed as a bundled dependency
gets its own overrides too, since it contributes what its own tarball would contain.
Not done: `publishConfig.directory` (publishing a subdirectory, with its own manifest) and
`publishConfig.executableFiles`, which are separate features, and `bun pm diff`, whose local side
reads `package.json` raw (it does not resolve `workspace:` either), so for a package that uses
overrides it reports them as a `package.json` change against the registry.

The fork's bun-types workflow is still red for the reason described on 2026-09-10: it installs
`@types/node@latest`, and upstream's own pull requests fail the same checks until oven-sh/bun#42230
(or a newer `@types/node`) lands. Nothing in the stack causes it.

Files: `src/runtime/cli/pack_command.rs`, `docs/pm/cli/publish.mdx`, `docs/pm/cli/pm.mdx`,
`docs/pm/workspaces.mdx`, `test/cli/install/bun-pack.test.ts`, `test/cli/install/bun-publish.test.ts`.

### 2026-09-13: SOCKS5 proxies for `fetch()` and `bun install`

`fetch`'s `proxy` option and the `HTTP_PROXY`/`HTTPS_PROXY` variables took `http://` and `https://`
proxies and nothing else: a `socks5://` URL failed every request with `UnsupportedProxyProtocol`. That
leaves out the proxy `ssh -D` opens, a local Tor client, and a good share of corporate and scraping
setups. It cannot be fixed from userland either, because the HTTP client owns the socket: node's proxy
agents do not apply to Bun's `fetch`, and the packages written to fill the gap reimplement HTTP on top
of `Bun.connect` and lose everything else `fetch` does. oven-sh/bun#16812 (42 upvotes, open since
January 2025) links two older requests for the same thing, and its thread is people trading those
workarounds. Now the URL just works, in the option and in the environment, for `fetch`, `node:http`
(which sits on the same client) and `bun install`:

```ts
await fetch("https://example.com", { proxy: "socks5://127.0.0.1:1080" });

// RFC 1929 username/password, percent-decoded from the URL
await fetch("http://intranet.corp/", {
  proxy: "socks5://build:s3cr%40t@bastion.example.com",
});
```

```sh
ssh -N -D 1080 bastion.example.com &
HTTP_PROXY=socks5://127.0.0.1:1080 HTTPS_PROXY=socks5://127.0.0.1:1080 bun install
```

The hostname always goes to the proxy as a name (an IP literal as an address), so the proxy resolves
it: names only its network knows and `.onion` addresses work, and no DNS query leaves the machine.
That is what curl calls `socks5h://`; both spellings are accepted and mean the same, as in Go's
`net/http`. The port defaults to 1080. Twelve new `error.code` values say why a proxy did not connect
(`SocksProxyConnectionRefused`, `SocksProxyHostUnreachable`, `SocksProxyAuthenticationFailed`,
`SocksProxyInvalidResponse` when the URL points at something that is not a SOCKS5 server, ...), each
with a one-line message, and `verbose: true` prints the negotiation.

The protocol lives in `src/http/socks5.rs` as a `Handshake` that does no I/O: it is built with the
three messages it may have to send (greeting, username/password, CONNECT), is fed whatever the socket
read, buffers a partial reply, and says "need more", "established" (with any bytes that followed the
reply) or which error. A reply whose first byte cannot start a SOCKS message is rejected at once, so
an HTTP server on the proxy port fails fast instead of waiting for a timeout, and at most 262 bytes are
ever buffered. `HTTPClient` drives it from three hooks, all gated on the proxy URL's scheme so that
nothing changes for other requests: `on_writable` starts the negotiation on a fresh connection instead
of writing the request (the request stage parks at `ProxyHandshake`, where a CONNECT proxy's does),
`on_data` feeds replies in, and `send_initial_request_payload` writes an ordinary origin-form request
once the socket is a pipe to the origin. For an `https://` target the end of the negotiation is where
a `200` to `CONNECT` leaves an HTTP proxy's socket, so it starts the same `ProxyTunnel`: the TLS
handshake with the origin, certificate verification against the origin's name, `checkServerIdentity`
and the `tls` options all run inside it unchanged, and so does keep-alive, since the pool already
files a tunnel under proxy, target and credentials.

Pooling is where the care went. A socket that has been through a SOCKS CONNECT reaches one target,
but the pool files a tunnel-less socket under the address it was dialed at, which is the proxy's. So a
plain `http://` request through SOCKS is neither taken from the pool (it could be handed a socket to
an HTTP proxy listening on the same port, which "mixed port" proxies do) nor parked there: each one
opens its own connection through the proxy. A redirect renegotiates for every hop, and may change
proxy kind on the way when `HTTP_PROXY` and `HTTPS_PROXY` differ. The tunnel pool key hashes the
scheme and the URL's raw username and password, not the `Proxy-Authorization` value it is built from
for HTTP proxies: a self-review showed that one goes missing when `proxy.headers` carries its own or
when the userinfo is not valid percent-encoding, and two SOCKS identities must never share a
connection, because Tor hands out circuits per credential. A `unix:` socket request ignores a SOCKS
proxy from the environment, as it in effect ignores any other. The timer follows the client's rule
that reads do not extend a deadline: each message the proxy has to answer gets one window, and the TLS
handshake inside the tunnel gets a fresh one.

Not done: SOCKS4/4a (still `UnsupportedProxyProtocol`), GSSAPI, resolving the name locally for
`socks5://` the way curl does, keep-alive for `http://` origins (a pool key with the target in it would
do), and `WebSocket`'s `proxy` option, which has its own client. `ALL_PROXY` was on this list until
upstream added the variable on 2026-09-15 (oven-sh/bun#42692). Upstream leaves a `socks5://` value in
it alone because its client cannot speak SOCKS; this patch lets `socks5://` and `socks5h://` through,
so `ALL_PROXY=socks5://127.0.0.1:1080`, the usual way to name a SOCKS proxy, works for `fetch` and
`bun install`. Three older bugs turned up while testing and were reported separately rather than
fixed here: a proxy URL with a username and no password (`http://user@host:8080`, the usual shape of a
Tor isolation token) was parsed as the hostname `user@host` (fixed upstream in the same PR since);
`bun install --cafile`/`--ca` does not reach the TLS handshake inside any proxy tunnel, so
a private registry behind a proxy fails certificate verification (the install test here uses
`NODE_TLS_REJECT_UNAUTHORIZED=0` for that reason); and `verbose: true` has lost the `>` in front of
request lines.

The fork's bun-types workflow should be green again with this push: a newer `@types/node` ended the
breakage described on 2026-09-10, and the types test passes locally on the rebased stack.

Files: `src/http/socks5.rs` (new), `src/http/lib.rs`, `src/http/HTTPThread.rs`, `src/http/InternalState.rs`,
`src/http/error.rs`, `src/url/lib.rs` (`is_socks5`, default port), `src/dotenv/env_loader.rs` (`all_proxy`),
`src/runtime/webcore/fetch/FetchTasklet.rs` (error messages), `packages/bun-types/globals.d.ts`,
`packages/bun-types/bun.d.ts`, `docs/guides/http/proxy.mdx`,
`docs/runtime/networking/fetch.mdx`, `test/js/bun/http/proxy.test.ts` (43 tests against an in-process
SOCKS5 server), `test/js/bun/http/proxy-stress-errors.test.ts`, `test/integration/bun-types/fixture/fetch.ts`.

### 2026-09-14: `Bun.JWT`

Bun has the pieces of an authenticated HTTP service built in (`Bun.serve`, `Bun.password`,
`Bun.CSRF`, `Bun.Cookie`, `Bun.secrets`, the SQL and Redis clients), and then every one of those
services installs `jsonwebtoken` or `jose` to issue and check its tokens. oven-sh/bun#27727 asks for
the missing piece. `Bun.JWT` is three synchronous functions next to `Bun.CSRF`: `sign`, `verify` and
`decode`, for JWTs in the JWS compact form with every signature algorithm in common use (`HS256/384/512`,
`RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA`, plus RFC 9864's name `Ed25519`).

```ts
const token = Bun.JWT.sign({ sub: "user_123" }, secret, { expiresIn: "2h" });
const { sub } = Bun.JWT.verify(token, secret);

// Asymmetric: the algorithm follows from the key (here ES256, RS256 or EdDSA).
const privateKey = await Bun.file("private.pem").text();
const signed = Bun.JWT.sign({ sub: "user_123" }, privateKey, {
  issuer: "https://auth.example.com",
  audience: "api",
  keyId: "2026-01",
});
try {
  Bun.JWT.verify(signed, publicKey, {
    issuer: "https://auth.example.com",
    audience: "api",
    maxAge: "1h",
  });
} catch (error) {
  error.code; // "ERR_JWT_EXPIRED", "ERR_JWT_CLAIM_VALIDATION_FAILED", ...
}

// A JWKS: read the unverified header to pick the key, then verify with it.
const { kid } = Bun.JWT.decode(signed).header;
const key = jwks.keys.find(key => key.kid === kid);
Bun.JWT.verify(signed, key);
```

A key can be a secret (string or bytes), a PEM string or the bytes of a PEM file (PKCS#8, PKCS#1,
SEC1, SPKI, X.509 certificates), a `KeyObject`, a `CryptoKey` (non-extractable ones included) or a
JSON Web Key object as served by a JWKS endpoint. The option names are `jsonwebtoken`'s where it has
them (`expiresIn`, `notBefore`, `issuer`, `audience`, `subject`, `algorithms`, `clockTolerance`,
`maxAge`, `ignoreExpiration`, `complete`, ...) so that switching is mostly a find and replace, with
`jose`'s `requiredClaims` and `currentDate` added. The ones that differ (`jwtid`, `keyid`,
`clockTimestamp`) are errors that name the option that was meant, as is any other unknown name.
Failures are `JWTError`s with a `code` from `ErrorCode.ts`, and `expiredAt`, `date` or `claim` where
that helps.

The part that needed thought is what a verifier must never do, because the header that names the
algorithm is written by whoever made the token:

- The kind of key decides which algorithms are acceptable, not the token. A secret verifies `HS*` only,
  an RSA key `RS*`/`PS*`, an EC key the one `ES*` of its curve, an Ed25519 key `EdDSA`. A `CryptoKey`,
  or a JWK with an `alg`, verifies exactly the algorithm it names. `algorithms` can narrow that, never
  widen it.
- A string or buffer with a `-----BEGIN` header anywhere in it is parsed as PEM or refused. It is never
  an HMAC secret, which closes the classic confusion attack (an `HS256` token signed with the text of
  the RSA public key) for every way of passing the key. A secret `KeyObject` is the explicit way out.
- `none` does not exist, a `crit` header is refused (RFC 7515 4.1.11), five-part tokens are reported
  as unsupported JWE, and segments must be valid UTF-8 JSON objects in canonical, unpadded base64url.
  Canonical means the unused bits of the last character are zero: otherwise one signed token has up to
  16 spellings that all verify, enough to walk past a deny list keyed on the token string.
- RSA keys under 2048 bits are refused for signing and verifying (RFC 7518 3.3), an empty secret is
  refused however it is passed, ECDSA signatures must have the exact P1363 length, HMACs are compared
  in constant time.
- A JWK's `use`, `alg` and `key_ops` are respected. JWKs are plain objects, so the cache remembers the
  members an entry was made from: one that is rotated or restricted in place (`Object.assign(jwk, next)`,
  `jwk.alg = "RS256"`) does not keep verifying as what it used to be.
- The signature is checked before the payload is parsed. Options are the object's own properties, read
  exactly once onto an object without a prototype: an accessor cannot show validation one value and use
  another, and a polluted `Object.prototype` (`ignoreExpiration = true`) cannot switch a check off. A
  name that is not an option throws instead of being a check that is silently not made (`{ jwtid }`,
  `{ audiance }`, a singular `algorithm`). `requiredClaims` looks at own properties, so
  `["constructor"]` is not satisfied by every object.
- Error messages never contain the key: the generic `ERR_INVALID_ARG_VALUE` would have printed it.
- A duration string needs a unit. `jsonwebtoken` reads `"60"` as milliseconds and `60` as seconds;
  here `"60"` is an error, and so is anything that overflows to `Infinity` (JSON would write
  `"exp": null`).
- `sign` takes a plain object. A `Map`, a `Date`, a class instance with hidden fields or a promise
  that was not awaited would otherwise be signed as `{}` or as whatever it happens to contain.

About half of that list comes out of a review pass that attacked the first version (algorithm confusion
through every key form, signature malleability, the key caches, mutation testing of the test file). The
signature and algorithm rules held; the empty `oct` secret, the identity-keyed JWK cache, `key_ops`, the
non-canonical base64url, the ignored option names, the inherited `requiredClaims` and options, and the
overflowing durations were found there, and each now has a test that fails without its fix.

It is a builtin TypeScript module (`internal/jwt`, loaded the first time `Bun.JWT` is touched) over
native primitives: `Bun.CryptoHasher` for HMAC, the `node:crypto` binding's one-shot `sign`/`verify`
and key parsers for the rest, taken from the binding directly so that neither loading nor patching
`node:crypto` matters, and only built when the first asymmetric key shows up. Parsed PEM strings, JWKs, `KeyObject`s and `CryptoKey`s are cached (a `WeakMap`,
and a 16-entry map for strings), since parsing a key costs about what verifying with it does. One C++
change: `KeyObject.from()` warns (DEP0204) for non-extractable `CryptoKey`s and passing a `CryptoKey`
to `crypto.sign` warns too (DEP0203), so the body of `KeyObject.from()` moved into a helper and the
binding gained an internal entry without the warning. The `KeyObject` is used inside the module and
never returned (code that patches `KeyObject.prototype` can still see it, as it can call `KeyObject.from()`).

Checked against the examples of RFC 7515 (A.1 to A.4) and RFC 8037 (A.4), and both ways against
`jsonwebtoken` for the seven algorithms it shares. Not done: JWE, an async key resolver (JWKS
fetching and caching is a `fetch` and a `find`), `ES256K` and `Ed448` (BoringSSL has neither), and a
native fast path. I did not benchmark it and make no speed claim. If it turns out to matter, the HS256
path is small enough to move to Rust without changing the API.

Files: `src/js/internal/jwt.ts` (new), `src/jsc/bindings/BunObject.cpp`, `src/jsc/bindings/ErrorCode.ts`
(seven `ERR_JWT_*` codes), `src/jsc/bindings/node/crypto/JSKeyObjectConstructor.cpp`, `.h`,
`src/jsc/bindings/node/crypto/node_crypto_binding.cpp`, `packages/bun-types/bun.d.ts`,
`docs/runtime/jwt.mdx` (new), `docs/runtime/bun-apis.mdx`, `docs/docs.json`,
`test/js/bun/jwt/jwt.test.ts` (new), `test/integration/bun-types/fixture/jwt.ts` (new).

### 2026-09-15: `.kill()`, `.signal()` and `.timeout()` for `$`

A `$` command could not be stopped. `ShellPromise` had no `kill()`, no pid, no `AbortSignal` and no
timeout, so a dev server, a `ping`, a hung `curl` or a test run started from the shell ran until it
felt like ending, and the usual advice in oven-sh/bun#11868 (open since June 2024) is to give up the
template literal and use `Bun.spawn`. oven-sh/bun#18247 asks for the `AbortSignal` form of the same
thing; tools that run user commands (an agent's shell tool, a task runner, a test harness) need it to
cancel work. Now there are three ways in, all of which do the same thing:

```ts
await $`curl ${url}`.timeout(5000); // kill it if it is still running after 5 s

const controller = new AbortController();
const tests = $`bun test`.nothrow().signal(controller.signal);
cancelButton.onclick = () => controller.abort();
(await tests).exitCode; // 143 when cancelled

const server = $`bun run dev`.nothrow().run(); // start now, await later
server.kill(); // or .kill("SIGKILL"), .kill(9)
await server;

await $`bun run build`.timeout(60_000).killSignal("SIGKILL");
```

They stop the script, not one command. Every process it is running gets the signal (each member of a
pipeline, command substitutions, subshells, the condition of an `if`), nothing else starts (the rest
of a `;`, `&&` or `||` list, the other branch), builtins that are waiting for input see it end, and
`yes`, the one builtin with no end of its own, stops. The promise then settles the way it does for any
other exit code, with 128 plus the signal number (143 for `SIGTERM`, 137 for `SIGKILL`, on Windows
too): a `ShellError` unless `.nothrow()` was called, and `stdout`/`stderr` hold what was written until
then, which is what one wants to see of a command that hung. That is `Bun.spawn`'s model (`signal`,
`timeout`, `killSignal`, `proc.kill()`, none of which reject with an `AbortError`) rather than
`fetch`'s, and it is what #18247 proposed. The code is forced rather than taken from whatever ran
last, so a process that catches `SIGTERM` and exits 0, or a pipeline whose last member is a builtin,
cannot make a cancelled script look like a success. A script killed before it started runs nothing (an
already aborted signal counts), one that has finished ignores it, and only the first signal decides
the exit code, so `kill()` and then `kill("SIGKILL")` for whatever ignored the first one still reports 143. The signal argument is parsed by the code behind `Subprocess.kill()`; 0 is refused.

Most of the machinery was there. Upstream recently taught the interpreter to wind a script down after
a JS error (`Interpreter::fail`: kill the subprocesses, let the tree finish, start nothing new), and
`kill` is that path with a signal of the caller's choice and a normal settlement at the end. A new
`stopping()` (failed or killed) replaces `failed()` at the six places that decide whether to go on.
What was new:

- The exit code is replaced in `finish()`, the one place every ending goes through.
- Input of builtins. `IOReader::end_for_readers()` hands every listener the EOF callback it would get
  anyway, so `cat`, `wc`, `head`, `sort` and friends finish through their ordinary end-of-input path
  instead of each growing a cancel path. `kill` does that for the script's own stdin (a terminal never
  ends) and for the stdin of every running builtin (a pipe from a killed member can be held open by
  that member's children). The reader remembers it, so a builtin that only turns to stdin later
  (`head file -`) finds it ended too.
- Grandchildren. Signals go to the processes the shell started, and `sh -c "sleep 100; ..."` leaves
  a `sleep` behind that still holds the stdout pipe, so the promise would only settle when that
  exits. After a kill, a process that exits (or had exited already) has its pipes read once more and
  closed instead of waited for, which is what `Subprocess` does after its own `timeout`.
- Kill-before-run lives on `ParsedShellScript` (where `cwd`, `env` and `quiet` already wait for the
  interpreter to exist), so JS never has to turn a signal name into a number.

A review pass over the first version (two readers, one on lifetimes, one on the state machine) found
four holes, all in the two middle points above: a builtin that had read stdin to its end stayed
registered on the reader, so the kill dispatched EOF to a node that had been freed and reused
(a panic); a process that had exited before the kill never had its pipes closed; a builtin downstream
of a pipe held by a grandchild was not ended; and the `head file -` case. Each has a test now, and a
160-round stress run (32 script shapes, random kill delays, quiet and not, one and two signals) comes
back clean in the ASAN build with stdin closed and with stdin open. The first hole is older than this
feature: `on_reader_done_cb` and `on_reader_error` never dropped their listeners, so in soup
`` $`sort; wc -l` `` with an empty stdin panicked ("not sort or uniq"), and in upstream
`` $`cat; (cat)` `` does with the builtin `cat` that Windows has by default. EOF and errors now take
the listener list with them, which fixes both.

`.run()` has existed all along but was not in the types or the docs; it is now, since "start now,
await later" is how one gets something to call `kill()` on.

Not done: signalling a process group (a grandchild survives, as it does with `child_process`), an
escalation timer from `SIGTERM` to `SIGKILL`, cancelling a builtin in the middle of file system work
(`rm -rf`, `cp -r` and `ls -R` finish first) or one that is blocked writing into a pipe nobody reads,
a `killed` or `signalCode` field on the result (compare `exitCode` with 143), and defaults on `$`
itself. Three older bugs turned up while testing and were reported rather than fixed here:
`` $`yes > /dev/null` `` never returns to the event loop, because every write to a file completes
synchronously and `yes` immediately queues the next one, so no JS runs and nothing can kill it (the
test for `yes` writes to a pipe for that reason); `` $`ls -R bigdir | true` `` never settles, kill or
no kill; and the `cat; (cat)` panic above, for upstream to fix on its own schedule.

One repair to an older soup patch: `shell-pipe-read-fault.test.ts` injects faults into the pipes of
`head -c 64 /dev/zero`, which stopped being a subprocess when `head` became a builtin on 2026-08-26,
so four of its tests had been failing since. The fixtures now name the system's `head` by path; that
change is folded into the `head`/`tail` commit.

Files: `src/js/builtins/shell.ts`, `src/runtime/shell/interpreter.rs` (`kill`, `stopping`,
`killed_exit_code`), `src/runtime/shell/ParsedShellScript.rs`, `src/runtime/shell/subproc.rs`
(`close_pipes_after_kill`), `src/runtime/shell/IOReader.rs` (`end_for_readers`, listeners dropped at
EOF), `src/runtime/shell/builtin/yes.rs`, `src/runtime/shell/states/{Cmd,Pipeline,Expansion,CondExpr}.rs`,
`src/runtime/shell/interpreter.bind.ts`, `src/runtime/shell/ParsedShellScript.bind.ts`,
`src/jsc/bindings/js_classes.ts`, `src/jsc/bindings/ZigGlobalObject.cpp` (`$inheritsAbortSignal()`,
which is what `signal()` asks since oven-sh/bun#50284 removed `$isAbortSignal()`),
`packages/bun-types/shell.d.ts`, `docs/runtime/shell.mdx`, `test/js/bun/shell/kill.test.ts` (new),
`test/integration/bun-types/fixture/index.ts`.

### 2026-09-16: `/* v8 ignore next */` and friends for `bun test --coverage`

`bun test --coverage` had no way to say "this code is not worth a test". A branch for a platform the
CI never runs on, a `never` guard, the `process.exit()` in a logger: each one is an uncovered line
forever, which makes `coverageThreshold = 1.0` unusable and is the reason several people in
oven-sh/bun#7662 (32 upvotes, open since December 2023) give for staying on Vitest or Jest. Every other
coverage tool reads comment hints, and the maintainer's answer in the thread was that a first version
that works by lines would be fine. That is what this is, and it reads the hints that c8, Vitest and
Node.js already read, so code that moves over keeps working:

```ts
export function parse(input: string) {
  /* v8 ignore next 3 */
  if (typeof input !== "string") {
    throw new TypeError("input must be a string");
  }
  return input.trim();
}

log(error); /* v8 ignore next */ // after code: this line only

/* v8 ignore start */
export enum Color {
  Red, // the function an enum compiles to leaves the report too
  Green,
}
/* v8 ignore stop */

export class Shape {
  /* v8 ignore next */
  async debug() {
    // the whole method, and the functions in it, whether it ran or not
  }
}

/* v8 ignore file */
```

`c8`, `istanbul` and `node:coverage` work in place of `v8`, `/* node:coverage disable */` and
`enable` are `start` and `stop`, `// v8 ignore next` works as a line comment, and text after the hint
(a reason, `next: why`, the `-- @preserve` other transpilers need) is fine. The rules are those of
v8-to-istanbul, which c8 and Vitest's v8 provider are built on: the line of the hint and the next N
when the comment stands alone, only its own line when it follows code, `start` without `stop` runs to
the end of the file. One thing differs on purpose. c8 counts an ignored line as covered; here it
leaves the report (no `DA` record, not in `LF`/`LH`, its functions not in `FNF`), which is what
istanbul does and keeps `lcov.info` and the text table in agreement.

The one rule that goes beyond lines: a function that starts on an ignored line is ignored as a
whole, with its body and the functions inside it. Bun's report only knows lines and functions, and it
already treats a function that never ran as a unit (its whole span is marked uncovered in one go), so
the function is the natural thing for `ignore next` to take, and it is what everyone who writes
`/* istanbul ignore next */` above a method expects. Finding the line a function starts on was the
hard part, and a review pass found two ways the first version got it wrong:

- JSC's range for a method starts at `async`, `get`, `set`, `*` or `[`, none of which has a source
  mapping of its own, and on an indented line the mapping before them is a filler that repeats the
  position of the last token of the line above. So `async ignored() {}` resolved to the last line of
  the previous method, and ignoring one method could quietly drop its neighbour. The start line is
  now the first mapping at or after the function's first token (the key or the name), and a mapping
  before it is only the fallback.
- JSC also lists the module itself as a function, and so is the function Bun wraps a CommonJS module
  in. Neither has a line of its own, so a hint on line 1 made them "start" on the first statement
  and took the whole file out of the report. Ranges that span the whole source are never ignored as
  functions.

A never-called function that is ignored also no longer marks its span as uncovered before it is
removed, because that span can reach into the method above it for the reason in the first point.

Hints are read from the file on disk when the report is written, not in the parser: comments do not
survive transpiling, the transpiler cache can skip the parser altogether, and `--parallel` workers
write their own reports. The one function both the serial runner and the workers report through
(`for_each_coverage_report`) reads the file, and the coordinator merges reports that already have the
lines removed. A file without the words `ignore` or `node:coverage` costs two SIMD scans. A source
with fewer lines than the report (a plugin's output) gets no hints, and neither does anything when
`coverageIgnoreSourcemaps` is set, since the report then counts lines of transpiled code.

Not done: `ignore if` / `ignore else` and istanbul's "next syntax node" reading of `ignore next` (an
`if` that spans several lines needs `next N` or `start`/`stop`; both would need the parser), a bunfig
switch to turn hints off, and telling a hint in a string literal from one in a comment (c8 and Node
do not either). While testing, the report turned out to misattribute lines around functions that
never ran (the last line of one is reported as covered, a one-line one entirely, and a never-called
`async` or getter method marks the last line of the method above it as uncovered). Upstream already
has open PRs that rework line attribution (oven-sh/bun#41528, oven-sh/bun#38282), so that was left
alone, and the tests here only assert what does not depend on it.

Two notes on the rebase. Upstream rewrote fetch's proxy handling the day before
(oven-sh/bun#42692: `ALL_PROXY`, `NO_PROXY` grammar, `proxy: false`, `Bun.FetchSession`), which
conflicted with the SOCKS5 patch in six files. The resolution keeps upstream's code and adds one
thing: upstream ignores a `socks5://` value in `ALL_PROXY` because its client cannot speak SOCKS, and
here it can, so `ALL_PROXY=socks5://127.0.0.1:1080` now works for `fetch` and `bun install` (with a
test; `socks4://` is still left alone). And upstream now builds with LLVM 23.1.1 and Rust
nightly-2026-09-15, which is what this stack was built and tested with.

The fork's bun-types workflow will be red with this push, and it is not this stack's doing: since
2026-09-15 20:36 UTC the registry's `latest` tag of `@types/node` points at 22.20.3, whose typings the
augmentations in bun-types do not fit, so 10 of the 21 tests in `bun-types.test.ts` fail on a clean
checkout of upstream main too, with the same diagnostics. It should go green again on its own once
the tag moves back to the 26.x line, as it did after 2026-09-10.

Files: `src/sourcemap_jsc/CodeCoverage.rs` (`ignore_hints`, `Report::ignore_lines`,
`original_start_line`, `is_whole_source`), `src/runtime/cli/test_command.rs`
(`coverage::ignore_hints_for`), `docs/test/code-coverage.mdx`, `docs/test/configuration.mdx`,
`test/cli/test/coverage.test.ts`.

### 2026-09-17: `#semver:<range>` for git and GitHub dependencies

A package that is released as git tags instead of on npm (uWebSockets.js is the usual example, an
in-house library on a private git server the common one) could only be pinned: `#v20.31.0`, a
branch, or a commit. npm, pnpm and yarn all read `#semver:<range>` as "the highest version tag in
this range", which is what makes such a dependency updatable, and bun passed the text to git as a
ref: `fatal: invalid object name 'semver'`, then `no commit matching "semver:^20.31.0"`, or for a
`github:` dependency a 404 from the tarball API. oven-sh/bun#5870 has been open since September
2023, and three more reports of the same thing (#4978, #5739, #10526) have been closed since. Now it
works, for every way of writing a git dependency:

```json
{
  "dependencies": {
    "uWebSockets.js": "github:uNetworking/uWebSockets.js#semver:^20.31.0",
    "design-system": "git+ssh://git@git.example.com/acme/design-system.git#semver:~2.4",
    "protocol": "acme/protocol#semver:>=1.0.0 <3"
  }
}
```

```sh
bun add "github:uNetworking/uWebSockets.js#semver:^20.31.0"
# installed uWebSockets.js@github:uNetworking/uWebSockets.js#9ec36de   (v20.71.0 today)
bun update   # a newer 20.x has been tagged since: the lockfile moves to its commit
```

A version tag is what pnpm and pacote take for one: `1.2.3` or `v1.2.3`, with an optional
prerelease or build suffix. `v2`, `release-1.2.3` and `nightly` are not versions. The range is
parsed and matched by the code behind registry dependencies, so `^`, `~`, `x`, hyphen ranges and
`||` work and a prerelease tag is only picked by a range that names a prerelease of the same
version. `semver:%5E1.2.3` is decoded first, an empty range or `*` means the highest release, and
something that is not a range (`semver:nightly`) matches nothing rather than everything, with
`no version tag satisfying "nightly" found for "pkg" (but repository exists)`. The lockfile records
the commit the tag points to (for an annotated tag the commit, not the tag object), so an install
from the lockfile never looks at tags, and `bun update` does.

The two kinds of dependency get there differently. A git dependency already goes clone, then
"which commit is this committish" (`git log -1` in the bare clone), then checkout. For a `semver:`
committish the middle step is `git ls-remote --tags` on the bare clone instead, and everything
around it is unchanged. A `github:` dependency is never cloned: it is one tarball download from the
API, which wants a ref. For a range, the same commit task now runs first, without a clone, as
`git ls-remote --tags https://github.com/<owner>/<repo>.git`, which is what npm does, costs one
round trip, returns every tag at once (the REST API pages them, 100 at a time) and is not subject to
the API's rate limit. The tarball is then requested by commit. `GITHUB_SERVER_URL` names the host the
way `GITHUB_API_URL` already names the API, which is how both are set on a GitHub Enterprise Server
runner, and it is what lets the test serve a repository over git's dumb HTTP protocol from
`Bun.serve`. The one new requirement is `git` itself for resolving a `github:` range that is not in
the lockfile yet.

A review pass (two readers, one on the task bookkeeping, one on parsing and the tests) found no
hang and no lifetime problem, and four things that are fixed in this commit:

- A git dependency reads the tags of the bare clone in the cache, and that clone never learned of a
  new one: it was refreshed with a plain `git fetch`, which in a `--bare` clone (no fetch refspec)
  updates no ref at all. So with a warm cache `bun update` never moved, and a range that only a
  new tag satisfies failed until `bun pm cache rm`. This patch made the refresh
  `git fetch --tags --force` until 2026-10-15; upstream now fetches branches and tags with explicit
  refspecs itself, so the rebase dropped that part. `github:` ranges always ask the remote.
- `query::parse` reads any text: `nightly` gives no comparator, but `vnext` or `xyz` give one that
  everything satisfies, so `#semver:vnext` installed the highest tag. What is not a range by the
  rule that tells `"pkg": "^1.2.3"` from `"pkg": "nightly"` in `dependencies` is now turned away
  first, and so is npm-package-arg's attribute list (`#semver:^1::path:packages/foo`), because bun
  has no `path:` and the root of the repository is not what that asks for.
- `Version::parse` stops at a byte it does not know and still reports success, so a tag like
  `v9.0.0+build_1` counted as 9.0.0, and a number too large for it reads as 0. Tags are checked in
  full now, with node-semver's limit of 16 digits.
- An optional dependency whose range nothing satisfies (or whose tags cannot be listed) failed the
  whole install. It is a warning now, as when the tarball of an optional dependency fails to
  download.

Not done. npm prefers the version that `HEAD` (or a ref named `latest`) points at when it satisfies
the range, and otherwise takes the highest; this always takes the highest, as pnpm does. While
testing, a percent-encoded committish on a `github:` dependency (`#feat%2Fx`, `#semver:%5E1.0.0`)
turned out to be dropped altogether by the shorthand parser, so the default branch is installed
without a word; that predates this change, affects branches too, and was reported rather than fixed
here. Encoded ranges do work on git URLs. The fixture repositories of the new tests have a `HEAD`,
unlike the shared one in that file: `git fetch` fails in a clone of a repository without one, which
no test had run into because none refreshed a cached clone.

Rebase notes: one conflict, in the SOUP patch for SOCKS5 (`env_loader.rs`: upstream switched the
proxy variables to a new URL parser the day after rewriting them; the resolution keeps upstream's
parser and the `socks5:` exception). The fork's bun-types workflow is still red for the reason given
yesterday (`@types/node@latest` is 22.20.3), upstream main fails the same ten tests, and it has now
been reported upstream.

Files: `src/install/repository.rs` (`semver_range`, `version_of_tag`, `is_version_range`,
`max_satisfying_tag`), `src/install/git_runner.rs` (`Step::Tags`),
`src/install/PackageManager/PackageManagerEnqueue.rs` (the `github:` lookup),
`src/install/PackageManager/runTasks.rs` (`alloc_github_remote_url`, the error messages),
`src/install/PackageManagerTask.rs`, `docs/pm/cli/add.mdx`,
`docs/pm/cli/install.mdx`, `docs/guides/install/add-git.mdx`,
`test/cli/install/bun-install-git-deps.test.ts`, `test/cli/install/bun-install-offline.test.ts`.

### 2026-09-18: `globalName` for IIFE bundles

A library that a page loads with a `<script>` tag has to put its API on a global. `format: "iife"`
wraps the bundle in a function so that nothing leaks, and that includes the exports: there was no
way to get them out. esbuild has `--global-name` for this. Bun's esbuild comparison page listed it
as "Not supported", the bundler docs said the IIFE format "does not support exposing its exports
under a global name", and three tests ported from esbuild were waiting for it as `todo`. Now it
works, from the CLI and from `Bun.build`:

```sh
bun build ./src/index.ts --outdir ./dist --format iife --global-name MyLib
```

```ts
await Bun.build({
  entrypoints: ["./src/index.ts"],
  outdir: "./dist",
  format: "iife",
  globalName: "MyLib",
});
```

```js
// dist/index.js
var MyLib = (() => {
  // ...
  return __toCommonJS(exports_src);
})();
```

```html
<script src="./dist/index.js"></script>
<script>
  MyLib.version; // a named export
  MyLib.default("Bun"); // the default export
</script>
```

The variable holds the module namespace of the entry point, with live bindings and `__esModule`,
which is what `format: "cjs"` assigns to `module.exports`. A CommonJS entry point gives its
`module.exports`, and so does a JSON or text entry point. The name can be a property path:
`acme.plugins["my-lib"]` prints `var acme;` and then `((acme ||= {}).plugins ||= {})["my-lib"] =`,
so the objects along the path are only created when they are missing and several bundles can share
one namespace. That is esbuild's behaviour, in the compact form it uses for targets that have `||=`
(Bun's own helpers already use `??=`). A path that starts with `this` assigns to the global object
and declares nothing. Every entry point's output assigns to the same name. The script of an HTML
entry point gets no assignment: Bun loads it as a module, where a `var` is not global and `this` is
undefined.

The linker already had the shape for this, because it follows esbuild's: a comment in
`LinkerContext::load` even says "the IIFE format only needs this when the global name is present",
above a condition that had no global name to test. So the change is small. The entry point gets a
forced exports object for `cjs`, or for `iife` with a global name, and the existing code then keeps
`__toCommonJS`, `__export` and the exports alive. The IIFE arm of `generate_entry_point_tail_js`,
which was `// TODO: iife`, returns `__toCommonJS(exports_entry)`, or `require_entry()` for a
CommonJS entry point. `post_process_js_chunk` writes the assignment in front of the wrapper, after
the hashbang, the banner and `"use strict"`, and counts it in the source map offsets. Two things
follow for IIFE output without a global name. An ESM entry point no longer gets an exports object
that nothing can read (with the unused `__toCommonJS` helper that came with it), so that output
shrinks. And a wrapped entry point is now called: before, `bun build --format=iife` of a CommonJS
entry point printed `var require_entry = __commonJS(...)` and never called it, so the bundle did
nothing. That is a known bug with an open upstream PR (oven-sh/bun#37843). The same statement was
needed here for `return require_entry()`, so this commit has the fix too. If the upstream PR
lands first, this patch shrinks by a few lines.

The name is parsed by hand (`parse_global_name`): a variable, then `.name` and `["name"]` segments,
with no escapes inside quotes, so every name is a slice of the option text. Property names can be
reserved words. The variable cannot be one, in sloppy or in strict code, because it is declared next
to the entry point's `"use strict"`. Validation happens where the linker options are filled in, next
to the "code splitting needs esm" check, so the CLI and `Bun.build` report the same two errors:
`Invalid global name "a..b": expected a variable name or a property path, such as "MyLib" or
"app.plugins.myLib"`, and `A global name is only supported when format is set to "iife"`. An error
was chosen over making the option imply `iife`, because it can be relaxed later and the reverse
cannot. A `globalName` that is not a string is a `TypeError`, and an empty one is unset, like
`banner`.

A review pass (two readers, one on the linker and one on parsing, docs and tests) found four things
that are fixed in this commit. A non-ASCII variable name (`café`) was written as UTF-8, but Bun reads
its own `// @bun` output as Latin-1, so a `--target=bun` bundle failed to load: the assignment is
ASCII now (`var caf\u{e9} =`, `ns["caf\u00E9"]`), as the printer does for identifiers. `let`,
`static`, `eval` and the other strict mode reserved words passed as variable names and broke next to
a `"use strict"` entry point. The script of an HTML entry point got the assignment, and a `this.`
path then throws when the page loads. And the flag was missing from the hand-written CLI reference.

Not done: escapes and whitespace inside the name, `import.meta` as the start of a path (esbuild takes
all three), and rollup's `output.globals`, the other half of building for a script tag (map an
external import to a global that is already on the page, oven-sh/bun#2531). While testing, a
CommonJS entry point whose top-level statements are all function declarations turned out to print
`var __INVALID__REF__ = __commonJS(...)` (a panic in debug builds) for `esm` and `iife` output. It
predates this change and was reported rather than fixed here.

Rebase notes: three conflicts, all from upstream's `Bun.ModuleGraph` change (oven-sh/bun#42590). In
the `append` patch, `Bun.write`'s helpers now take a `cx: &JsThread` where they took a global, and
`WriteFile::create` lost its callback arguments. In the `bun:sqlite` functions patch, `close(true)`
moved into `closeWithStatements()`, and the "not from inside a user-defined function" guard now sits
in front of it. In the `$` kill patch, `interrupted()` gained `context_stopped()` upstream and keeps
`stopping()` from the patch. The fork's bun-types workflow should be green again: `@types/node@latest`
is back on the 26.x line and the types test passes locally. One older soup mistake turned up while
running the bundler suites: the `bytes` loader patch of 2026-09-10 adds 24 bytes to the minified
`__toESM` helper, and three upstream tests pin exact output (`edgecase/EmitInvalidSourceMap2`, the
`npm/ReactSSR` file size and columns, one react-compiler snapshot). Their expectations are now updated
in that commit.

Files: `src/bundler/options.rs` (`parse_global_name`, `BundleOptions::global_name`),
`src/bundler/bundle_v2.rs` (validation), `src/bundler/LinkerContext.rs`,
`src/bundler/linker_context/postProcessJSChunk.rs` (`global_name_assignment`, the IIFE tail),
`src/options_types/context.rs`, `src/runtime/cli/Arguments.rs`, `src/runtime/cli/build_command.rs`,
`src/runtime/api/JSBundler.rs`, `src/runtime/api/js_bundle_completion_task.rs`,
`packages/bun-types/bun.d.ts`, `docs/bundler/index.mdx`, `docs/bundler/esbuild.mdx`,
`docs/snippets/cli/build.mdx`, `test/bundler/bundler_iife.test.ts`,
`test/bundler/esbuild/default.test.ts`, `test/bundler/esbuild/importstar.test.ts`,
`test/bundler/expectBundled.ts`, `test/integration/bun-types/fixture/build.ts`.

### 2026-09-19: `bun serve`, a static file server

Python has `python -m http.server`, PHP has `php -S`, and the answer for Bun has been `bunx serve`,
which is a download and somebody else's package. oven-sh/bun#12986 asks for a server that is simply
there, to preview a build, to look at a folder of HTML, to move a file to the laptop across the
room. `bun serve` printed `Script not found "serve"`. Now it serves a directory:

```sh
bun serve ./dist
# Bun v1.4.3 ready in 6.12 ms
#
# ➜ http://127.0.0.1:3000/
#   serving ./dist
#
# GET / 200 0.4ms
# GET /assets/index-4f2a.js 200 0.2ms
# GET /favicon.ico 404 0.1ms

bun serve                                # the current directory
bun serve ./dist --spa                   # index.html for the routes of a single-page app
bun serve ./dist --port 8080 --cors
bun serve ~/Downloads --host 0.0.0.0     # reachable from the phone, prints the LAN addresses
```

A file is sent with the `Content-Type` of its extension, `ETag`, `Last-Modified` and
`Cache-Control: no-cache`, so the browser revalidates on every load, gets a `304` for what did not
change and never shows a stale build. `Range` works (that part is `Bun.serve`'s own handling of a
`Bun.file()` body, sendfile included). A directory gets its `index.html` or, without one, a listing
(directories first, sizes, times, light and dark, `--no-listing` turns it off), and `/docs` is
redirected to `/docs/` so the relative links in either resolve. `/about` finds `about.html`, also
when there is a directory `about/` next to it, which is the layout a static export writes. A
`404.html` in the served directory is the not found page. `--spa` answers a path that matches no
file with the app's `index.html`, except when the last segment has a dot: a missing
`/assets/app.js` that comes back as HTML with a 200 is the classic "Unexpected token <". Requests are
logged unless `--quiet`. When the default port (whatever `Bun.serve` would pick: `bun --port`,
bunfig, the environment, 3000) is taken, the next free one of the ten after it is used and printed.
A port passed as `--port` is not a suggestion, and a taken one is an error.

What it will not send: anything outside the directory, and dotfiles. `..` is resolved by the URL
parser before anything is looked up. A segment that decodes to a separator or a NUL is refused (on
Windows also `\` and `:`, which would select a drive or an alternate data stream). Every path that
is served or listed goes through one function that resolves symlinks first and then checks the real
path, so a link is followed but not out of the directory, and neither a link nor another spelling
of a name (a Windows 8.3 short name) leads into `.git`. `.env` and friends are a 404 and are left
out of listings unless `--dotfiles` is passed. `/.well-known/`, at the top only, is exempt, because
RFC 8615 defines it as public. It listens on `127.0.0.1` unless told otherwise.

`serve` is not a new command in the dispatch table, because `bun serve` already means something:
the `serve` script of a package.json (every Vue CLI project has one), a file named `serve.ts`, a
`serve` binary in `node_modules/.bin`. All of those still run, and the static server is what
happens at the end of that list, where the "Script not found" error used to be. `bun run serve` and
`bun --if-present serve` never reach it. Nothing that worked yesterday does something else today,
and the bun team can promote it to a real command whenever they like; the substance is elsewhere.
That substance is one internal module, `src/js/internal/static_server.ts`, started the way
`bun ./index.html` starts `internal/html.ts`: the VM's `main_is_html_entrypoint: bool` became a
`BuiltinEntryPoint` enum (`None`, `Html`, `StaticServer`) and the C++ loader takes it as an
argument. The server is TypeScript on `Bun.serve`, `Bun.file` and `node:fs`, and says so in its
first line. Upstream's native directory routes (`"/*": { dir }`) were the obvious base and could not
be one: a miss there ends the response with an empty 404 instead of falling through to `fetch`, so
there is no place for a listing, a `404.html`, clean URLs or the SPA rule, no way to add a CORS
header or log a request, and it sends dotfiles. A `fallthrough` option on `{ dir }` routes would let
a later version hand the file serving back to native code.

The feature was built and tested on Linux, and then run on Windows, which found three bugs that
Linux never would have. The fixture had a file named `a & <b>.txt`, which NTFS does not allow.
`fs.realpathSync()` and `fs.promises.realpath()` disagree about 8.3 short names (only the native
one expands `C:\Users\RUNNER~1`), so under a short temp directory every file was "outside" the
root: the root now goes through `realpathSync.native`. And two servers ended up on one port,
because `development: false` quietly turns `reusePort` on in `Bun.serve`, which is `SO_REUSEPORT`
load balancing on Linux and port stealing on Windows: `reusePort: false` is now explicit, and the
test holds the port with a `reusePort` server so that it fails on Linux too if that line goes away.
For the same reason the default host is `127.0.0.1` and not `localhost`: `Bun.serve` binds
`localhost` to whichever of `::1` and `127.0.0.1` is free, so a second server on the same port is
not an error and the "next free port" logic never fires.

Two review passes (one reader attacking the server, one reading the CLI glue, the tests and the
docs against the code) found more, all fixed in this commit. A request without a usable `Host`
header (`GET / HTTP/1.0`) has a bare path as `req.url`, `new URL()` threw, and the answer was a 500
with a stack trace in the log. `--host ""` listened on every interface, because that is what
`Bun.serve` does with an empty hostname. `--spa` answered traversal probes and `/.git/HEAD` with
the app and a 200, which is harmless and looks terrible in a scanner. An unreadable file was a 500
from outside the handler and an unreadable directory a 500 from inside it; both are a 403 now. The
`.well-known` exemption applied at any depth. A backslash was refused on POSIX, where it is a
legal character in a name. The 301 had no `Cache-Control`, and browsers keep a 301 forever, which
is wrong for a port that serves a different project tomorrow. `bun serve --watch` failed with
`util.parseArgs`' advice about `--`, which Bun has already stripped; the error now says that Bun's
own flags go before `serve`. Colors went into `bun serve > access.log`, because
`Bun.enableANSIColors` is about the terminal and not about stdout. The port fallback recomputed
the default port from the environment and so ignored `bun --port` and bunfig. The `--quiet`
assertion in the test could not fail, the URL regex could match a line that had only half arrived,
and `bun run serve` in a test would have found a globally installed `serve` in `$PATH`. The first
version also carried the entry point as a second bool next to `main_is_html_entrypoint`, where
both could be true. That is the enum now.

Four older bugs in Bun turned up on the way and were reported rather than fixed here. In debug
builds every response without a body (204, 304, a redirect) carries
`content-type: application/octet-stream`, because `RequestContext` recognises the fallback MIME
type by comparing a pointer against a `const`, and only release builds merge the two copies. The
`localhost` double bind above (uSockets falls through to the next address family on `EADDRINUSE`).
`Bun.serve` ignores `If-Range` on file, directory and `Bun.file()` responses, so a download that is
resumed after the file changed gets a 206 of the new bytes; `bun serve` inherits that and will
inherit the fix. And on Windows `fs.promises.realpath("C:\\")` returns `"C:"`, which means the
current directory of the drive; serving a drive root works around it in one line.

Not done: compression (soup's `compress` option for `Bun.serve` would be one line here, but this
commit should not need that one), TLS flags, `--open`, a JSON listing, shell completions and an
entry for `serve` in the "did you mean" list (both are tables of real commands), a `Host` allow-list
against DNS rebinding, a cap on the size of a listing, and closing the window between the symlink
check and the open (it needs `openat2(RESOLVE_IN_ROOT)`, which the native directory route has and
JavaScript does not). The request log shows the status the handler chose, so a Range request reads
200 where the client saw 206. And the precedence above has a cost that the docs spell out:
`bun serve` in a directory with a `serve.js` runs that file, which is how `bun <name>` has always
worked and not what somebody who read "static file server" expects in a folder they do not trust.
A `bunfig.toml` with a `preload` there has the same effect on every `bun` command, so this is not a
new hole, but it is the argument for making `serve` a hard command one day.

Rebase notes: 33 patches onto oven-sh/bun 26e7a4b369, no conflicts, nothing dropped. The fork's
three workflows were green after yesterday's push.

Files: `src/js/internal/static_server.ts` (new), `src/runtime/cli/run_command.rs`
(`exec_static_server`, `boot_with_entry_point`), `src/jsc/VirtualMachine.rs` (`BuiltinEntryPoint`),
`src/jsc/bindings/HTMLEntryPoint.cpp` (`Bun__loadBuiltinEntryPoint`), `src/runtime/cli/mod.rs`
(the help text), `docs/runtime/http/static-server.mdx` (new), `docs/runtime/http/routing.mdx`,
`docs/docs.json`, `test/cli/serve/static-server.test.ts` (new).

### 2026-09-20: query logging for `Bun.SQL`

`Bun.SQL` had no way to show the queries it runs. oven-sh/bun#22203 asks for one ("Debugging is so
painful without this"), the workaround people pass around in that thread wraps the whole instance in
a `Proxy`, and every other driver has the switch: `debug` in postgres.js, `verbose` in
better-sqlite3, `log: ["query"]` in Prisma, `logger: true` in Drizzle. Now there is one, for
PostgreSQL, MySQL and SQLite alike, and like `BUN_CONFIG_VERBOSE_FETCH` it can be turned on from
outside the program:

```ts
import { SQL } from "bun";

const sql = new SQL({ debug: true });

await sql.begin(async tx => {
  const [user] =
    await tx`INSERT INTO users ${tx({ name: "Alice", age: 30 })} RETURNING id`;
  await tx`UPDATE accounts SET owner = ${user.id} WHERE id IN ${tx([1, 2])}`;
});
// [sql] BEGIN
// [sql] INSERT INTO users ("name", "age") VALUES($1, $2)  RETURNING id [ "Alice", 30 ]
// [sql] UPDATE accounts SET owner = $1  WHERE id IN ($2, $3) [ 7, 1, 2 ]
// [sql] COMMIT
```

```sh
BUN_CONFIG_VERBOSE_SQL=1 bun run index.ts   # no code change: Bun.sql, an ORM's instance, all of them
```

```ts
const sql = new SQL({
  debug(connection, query, parameters) {
    logger.debug({
      requestId: requests.getStore(),
      connection,
      query,
      parameters,
    });
  },
});
```

`debug: true` prints one line per query to stderr, right before the query goes to its connection:
the text the database gets (the `$1` or `?` placeholders Bun wrote, the `sql()` helpers expanded,
nothing interpolated), then the parameters on the same line, with a dim `[sql]` in front when
stderr has colors. The statements Bun sends on its own (`BEGIN`, `SAVEPOINT s0`, `COMMIT`, the
`ROLLBACK` after a throw) are there too, because a log without the transaction boundaries answers
half the questions. A query that never runs is not (a fragment, a query that is built and dropped,
one that is cancelled while it waits for a connection). `BUN_CONFIG_VERBOSE_SQL=1` (or `true`, the
values `BUN_CONFIG_VERBOSE_FETCH` takes) does the same for every instance that does not set `debug`,
from the environment or a `.env` file, and `debug: false` keeps one instance quiet. A function gets
`(connection, query, parameters)`, the first three arguments postgres.js passes to its `debug`
option, so a logger written for it carries over: the index of the pooled connection (the statements
of one transaction share one, SQLite is always `0`), the text, and an array of the parameters that
is the callback's own. SQLite's named parameters arrive as one object in that array, the way
`bun:sqlite` takes them as one argument.

Two things about the callback took some thought. It is called in the async context of the code
that ran the query. That sounds automatic and is not: a query that has to wait for a connection
(every query on a cold pool, any query on a busy one) is resumed from the socket event or from the
query that released the connection, so an `AsyncLocalStorage` store in the callback would be
missing or, worse, another request's. The frame is captured when the query asks the pool for a
connection and restored around the call, and a test that goes red without those two lines pins it
on PostgreSQL and MySQL. And the callback only observes. The first version let a throw reject the
query, which is what postgres.js does and reads well until the statement is `COMMIT`: Bun clears
its "needs a rollback" flag before it sends `COMMIT`, so a logger that failed at that moment sent
neither, and the connection went back to the pool with the transaction open. The next `BEGIN` on
it is a warning in PostgreSQL, an implicit commit in MySQL and an error in SQLite. A throw is now
reported as an uncaught exception, the way the callbacks of `sql.listen()` already are, and the
statement is sent. The built-in printer cannot throw at all: a parameter whose custom inspect
function throws is printed as `[ 2 parameters ]`.

It is all JavaScript, in the layer the three adapters share. Every query ends in the one
`handle.run(connection, query)` call of `runOn()` in `src/js/bun/sql.ts` (the pool, transactions
and reserved connections all go through it), and the hook sits in front of it. The text is not
stored on the query: the hook runs `normalizeQuery()` again, so only a debugged query pays for it,
and without `debug` the whole cost is one more argument per query. The printer goes through
`console.warn`, because `console.error` paints its line red, and it asks whether stderr itself has
colors, because `Bun.enableANSIColors` is also true when only stdout is a terminal and
`2> queries.log` should stay plain.

A review pass (two readers, one on the implementation and one on the docs, types and tests) is
where the `COMMIT` problem came from. It also found that the first version kept every query's text
and parameters alive for as long as the query object (hence the recomputation), that a lone
`Uint8Array` bound by the SQLite adapter was spread into an object with one key per byte, that
`FORCE_COLOR=0` counted as forced, that the environment variable took `off` and `FALSE` for yes,
that the docs said `sql.savepoint()` for what is `tx.savepoint()` and showed `debug: false` in the
option examples, which would have switched the environment variable off for everyone who copied
them, and that three tests could not fail: the one for "before the query runs" now looks at a file
database through a second connection from inside the callback.

Not done: the `LISTEN` and `UNLISTEN` that `sql.listen()` sends on its dedicated connection are not
reported (that connection retries a failed `LISTEN` forever, and a hook in there deserves its own
look), there is no duration or row count (it would take a second hook at the end of a query, and
postgres.js has none to be compatible with), and the parameter types postgres.js passes as a fourth
argument are not known to the JavaScript layer. Two older bugs turned up on the way. The callback
of `sql.begin()` loses its `AsyncLocalStorage` store when the pool has to connect first, so the
first transaction after a start runs without its request context; that was reported rather than
fixed here. And ``await expect(sql`...`).rejects`` hangs `bun test` for good, without even the test
timeout, because a query is lazy and `.rejects` does not call `then()`; upstream has an open PR for
it (oven-sh/bun#40996), as it has for a query that is cancelled before it runs and then never
settles (oven-sh/bun#41492).

Rebase notes: 34 patches onto oven-sh/bun fc297d4658, no textual conflicts, nothing dropped. One
patch stopped compiling all the same: upstream made `SignalCode::to_exit_code()` total
(oven-sh/bun#39970), and the `$` kill patch of 2026-09-15 used its `None` to refuse signal 0 and to
compute the exit code of a killed script. Two lines, folded into that commit, and its 34 tests pass.
The fork's three workflows were green after yesterday's push.

Files: `src/js/bun/sql.ts` (`debugQuery`, `debugFrameOf`, the hook in `runOn`),
`src/js/internal/sql/options.ts` (`parseDebugOption`), `src/js/internal/sql/shared.ts` (`printQuery`),
`packages/bun-types/sql.d.ts`, `docs/runtime/sql.mdx`, `docs/runtime/debugger.mdx`,
`docs/runtime/environment-variables.mdx`, `test/js/sql/sql-debug.test.ts` (new),
`test/integration/bun-types/fixture/sql.ts`.

### 2026-09-21: the Web Locks API (`navigator.locks`)

Every codebase with more than one async task has written this mutex: a promise chain in a module
variable, or `async-mutex`, `async-lock`, `await-lock` from npm. The web platform has had a real one
since 2019, Node.js ships it since 24.5, and Bun's compatibility page listed it as missing twice
(under `navigator` and under `node:worker_threads`). Now it is there, and because the state lives in
one place for the whole process, the same call that serializes two async tasks also serializes the
main thread and its Workers:

```ts
// One holder at a time, on whichever thread. Held until the promise the callback returns settles,
// and the request resolves with the callback's result afterwards.
const rows = await navigator.locks.request("reports.db", async lock => {
  return await rebuildReport();
});

// Any number of "shared" holders, or one "exclusive" one (the default).
await navigator.locks.request("config", { mode: "shared" }, () => readConfig());

// Don't wait: the callback gets null when the lock is taken.
await navigator.locks.request(
  "cache-refresh",
  { ifAvailable: true },
  async lock => {
    if (lock) await refreshCache();
  },
);

// Give up waiting after 5 seconds. Once the lock is held the signal has no say.
await navigator.locks.request(
  "export",
  { signal: AbortSignal.timeout(5000) },
  runExport,
);

// Take it from whoever has it; their request rejects with an AbortError.
await navigator.locks.request("leader", { steal: true }, lead);

await navigator.locks.query();
// { held: [{ name: "reports.db", mode: "exclusive", clientId: "bun-4242-0" }], pending: [] }

import { locks } from "node:worker_threads"; // the same LockManager, as in Node.js
```

It follows the specification (https://w3c.github.io/web-locks/) down to the parts that are easy to
get wrong: requests for a name are granted in order, so a shared request behind a waiting exclusive
one waits too and readers cannot starve a writer; `ifAvailable` fails when there is a queue even if
the held locks would be compatible; the callback never runs inside `request()`; a signal that aborts
after the registry granted the lock but before the callback's task ran means the callback is not
called and the lock goes straight back; a stolen lock's callback keeps running and what it returns
is dropped. The twelve web-platform-tests files for the API that do not need a DOM (`acquire`,
`held`, `ifAvailable`, `lock-attributes`, `mode-*`, `query*`, `resource-names`, `signal`, `steal`:
70 subtests, two of them with a Worker) pass, run through a throwaway `testharness.js` shim that is
not part of the commit. Node's own two test files are, unmodified (`test-web-locks.js`,
`test-web-locks-query.js`), and so are the details they pin down: the stolen lock's error is an
`AbortError` that says "The operation was aborted", the callback runs in the `AsyncLocalStorage`
context of the `request()` call (it is invoked from an event-loop task, so the frame is captured and
restored by hand), and the four `locks.request.*` diagnostics channels are published to. `Lock` and
`LockManager` are not globals, as in Node.

Node's tests found the first real bug. `request()` twice in a row, the second with `steal`: the
registry grants the first, breaks it for the second, and posts "granted" and then "broken" to the
thread. The callback ran on "granted", returned, its microtasks ran, the request resolved, and only
then did "broken" arrive for a request that no longer existed. The release now reports whether the
lock was still held, and a callback that finishes holding nothing rejects the way the specification
says it must.

The design is a process-wide registry in C++ (`WebLocks.cpp`: per name, the held locks and a deque
of pending requests, behind one mutex) and a JavaScript shell (`internal/web_locks.ts`: the two
classes, WebIDL argument handling, what to do when the registry says granted, not available or
broken). The registry posts its decisions with `ScriptExecutionContext::postTaskTo()` while it still
holds the mutex, which is what guarantees that every thread hears about its requests in the order
they were decided. The per-request JavaScript state is rooted natively, by a client object that
belongs to the context whose script made the request, and that is the second half of the design: a
request is owned. When the context stops, what it held is released and what it waited for is
dropped, without running any script. A Worker that exits or is terminated is one such context. A
disposed `Bun.ModuleGraph` is another (upstream's new multi-tenant graphs: "what a graph opens is
the graph's" now includes its locks, the host gets them back on `dispose()`, and a request that a
disposed graph's leftover code still makes stays pending like everything else it starts). The global
of a finished test file under `bun test --isolate` is the third, so a test that forgets to release a
lock cannot hang the next file.

Two decisions go beyond the specification, which has no notion of a thread that exits on its own. A
pending request keeps its thread's event loop alive exactly while a lock or request of another
thread is ahead of it. Without that, a Worker whose script is one `await navigator.locks.request()`
would exit silently while it waits (it has no listener, no timer, no port), which is what happens in
Node.js 26.3: the Worker exits with code 0 and never gets the lock. With "always", two requests on
one thread where the first never releases would keep the process from exiting, where an unsettled
promise normally does not; behind only its own thread's locks a request is exactly that, an
unsettled promise. The rule costs one pass over a name's queue per change, skipped when the whole
queue belongs to one thread, so 50,000 queued requests on one name stay linear. And `query()`
reports the whole process, with the caller's own held locks first. The specification says the whole
origin, the two WPT tests with a Worker expect it, and it is the only way to see a deadlock between
threads. Node reports only the calling thread, and its test reads `held[0]` as "my lock", hence the
order.

A review pass (three readers: the C++, the JavaScript against the specification, the tests and docs)
found the second bug, in the part described two paragraphs up. When a lock went to a waiting thread,
the registry posted the end of that thread's keep-alive first and the grant second. The first post
wakes the thread, and a Worker with nothing else to do could find its event loop empty and exit
before the grant was in its queue: one hand-over in about four thousand on sixteen cores, three in
eight when pinned to one. The grant goes first now, a test hands the lock over fifty times, and the
reviewer's loop ran fifteen thousand hand-overs without losing the Worker. The same pass found that
the abort handling trusted the `abort` event too much (an earlier listener calling
`stopImmediatePropagation()` left the request queued and later unsettled for good, an `abort` event
dispatched by hand on a signal that is not aborted rejected the request and leaked its lock, a
polluted `Object.prototype.capture` kept the listener from being removed); that a returned promise
with a throwing `constructor` getter escaped `dispatch()` and leaked the lock; that a missed
`ifAvailable` request published its `end` before its callback's promise had settled; that printing
`Lock.prototype` threw and `util.inspect()` lost the class names; that the interface objects had a
`length`; that stopping a client rotated every pending queue of the process under the mutex; that
two tests could not fail (one probed the lock before the first callback had run, one checked a flag
that is still false one task after any grant); and that the first docs sample rejects until its file
exists. All fixed in this commit, the behaviors with tests.

Checked beyond the tests in the commit: a stress run with six Workers and the main thread on three
names, mixed modes, `ifAvailable` and aborts (12,000 grants, no two holders that exclude each
other); the same with a `worker.terminate()` at random several times a second under ASAN (no crash,
nothing left held or pending); 150,000 requests with flat memory. The feature was built and run on
Windows as well (the new test file and Node's two pass there), which found nothing this time.

No change to `packages/bun-types`: `navigator.locks` and `locks` are declared by `@types/node`,
which bun-types depends on, and by `lib.dom.d.ts`; lines in the `worker.ts` fixture pin that it
type-checks under both.

One thing a reader of `WebLocks.cpp` should know: the registry posts while it holds its mutex, which
is what orders the events and is harmless because a post never blocks. The one exception is the
debug-only teardown gate that `worker-late-completion.test.ts` arms, which parks posters until the
Worker drains, and a stopping Worker needs the mutex before it drains. That test has no locks in it
and should not grow any.

Not done: locks do not reach across processes (in a browser they span tabs; here that would take a
lock file or a named OS primitive and a different failure model), there is no deadlock detection
(two threads that wait for each other wait, as with any lock, and with the keep-alive rule they now
do so visibly instead of one of them exiting), the `Lock` and `LockManager` interface objects are
not exposed as globals, and the records of a disposed graph's requests are dropped without rejecting
their promises, like everything else a disposed graph was waiting for. One unrelated bug turned up
and was reported rather than fixed here: a listener added with `addEventListener()` on the global
scope is called with `this === undefined` instead of the global object, on the main thread and in a
Worker, which is how the WPT helper `worker.js` (`const target = this`) failed before the shim
worked around it.

Rebase notes: 35 patches onto oven-sh/bun 2f6284cd03, two textual conflicts, nothing dropped. Both
sides had appended tests to `filesink.test.ts` (the `append` patch of 2026-08-29), and upstream's
"Typecheck the built-in modules" (oven-sh/bun#43649) retyped the function the query logging patch of
2026-09-20 adds a parameter to. That change also means upstream now runs `tsc` and oxlint over
`src/js` in its Lint workflow, which only runs on pull requests, so the fork's push CI cannot see
it. The whole stack passes `tsc`. A lint rule upstream added in the meantime (a property read in an
`if` and again in its body) flagged the `EventSource` patch of 2026-09-01 once and the
`expect.poll()` patch of 2026-09-08 three times; the fixes are folded into those commits and their
tests pass. The MySQL third of the query logging tests could not run in today's container (its
MariaDB refuses `root` over TCP, with stock Bun too); the PostgreSQL and SQLite parts pass. The
fork's three workflows were green after yesterday's push.

Since oven-sh/bun#50284 the contexts are Rust (`DomContext`), and C++ has no `ActiveDOMObject` to
derive a client from. The client holds its context weakly, and `DomContext` calls
`stopWebLocks()` when it has stopped its active objects and when it is dropped: the clients of the
thread whose context has stopped or is gone release what they held. The registry posts to the
realm of the client's thread, which is where the tasks for a `Bun.ModuleGraph` run too.

Files: `src/jsc/bindings/webcore/WebLocks.cpp`, `src/jsc/bindings/webcore/WebLocks.h` (new),
`src/jsc/webcore/DomContext.rs`, `src/jsc/webcore/DomContext.bind.ts`,
`src/jsc/webcore/active_object.rs` (`stopWebLocks`),
`src/js/internal/web_locks.ts` (new), `src/jsc/bindings/ZigGlobalObject.cpp` (the `locks` getter of
`navigator`), `src/js/node/worker_threads.ts` (`locks`), `docs/runtime/workers.mdx`,
`docs/runtime/web-apis.mdx`, `docs/runtime/nodejs-compat.mdx`, `docs/runtime/module-graph.mdx`,
`test/js/web/locks/locks.test.ts` (new), `test/js/node/test/parallel/test-web-locks.js`,
`test/js/node/test/parallel/test-web-locks-query.js` (from Node.js, unmodified),
`test/integration/bun-types/fixture/worker.ts`.

### 2026-09-23: `for` loops in Bun Shell, with `break` and `continue`

Bun Shell had `if` and `[[ ]]` but no loop of any kind. `` $`for i in 1 2 3; do echo $i; done` `` answered
`bun: command not found: for`, then the same for `do` and `done`. So the moment a script needed to
do something per file or per package it left the template literal for a JavaScript loop around many
small `$` calls, and a `package.json` script with a `for` in it, which works on Linux and macOS
because `bun run` hands it to `sh`, failed on Windows, where `bun run` uses Bun Shell. Now:

```ts
import { $ } from "bun";

await $`
  for file in src/*.ts; do
    echo checking $file
    bun run check.ts $file
  done
`;

// an interpolated array is one word per element, never split, never globbed
const packages = ["core", "cli", "my docs"];
await $`for pkg in ${packages}; do (cd packages/$pkg && bun run build); done`;

await $`
  for dir in packages/*; do
    [[ -f $dir/package.json ]] || continue
    for script in build test; do
      bun run --cwd $dir $script || break 2
    done
  done
`;
```

```json
{
  "scripts": {
    "build:all": "for pkg in packages/*; do bun run --cwd $pkg build; done"
  }
}
```

The words after `in` go through the same expansion as the arguments of a command (variables,
`$(...)` split into fields unless quoted, braces, globs, interpolated values), once, before the
first iteration. The variable is an ordinary shell variable: not exported, and it keeps its last
value after the loop. The loop exits with the status of the last command its body ran, or 0 if it
never ran. It can be a member of a pipeline (where it runs in a copy of the environment, like any
other member), an operand of `&&` and `||`, the condition of an `if`, and it nests. `break [n]` and
`continue [n]` are builtins. All of it was checked against bash 5.2, about sixty scripts by a review
pass on top of the tests: counts larger than the nesting end every loop, a count that is not a
positive integer is an error that also ends every loop (status 1), outside a loop they print
`break: only meaningful in a loop` and succeed, `( break )` is outside the loop while `$( break )`
and `break | cat` end what is left of the substitution or the pipeline member and never the loop
around it.

How it is built:

- Parser. `for`, `in`, `do` and `done` join `if`/`then`/`elif`/`else`/`fi` in the one mechanism the
  parser has for reserved words (`IfClauseTok`), so they get its two safety properties for free: a
  word is only reserved where the grammar looks for it (`echo done`, `for x in for in do done`, a
  variable called `in` all work), and an interpolated `${"done"}` is data and can never close a
  loop. `for x; do` without a list (it means `"$@"`, which Bun Shell does not have), an empty body
  and `done > file` are parse errors that say so, and `for $x in` explains that it wants the name.
- Interpreter. A new `For` state next to `If`: expand each word through the `Expansion` state `Cmd`
  uses, then run the body's statements once per field. An expansion that fails (a glob with no
  match) prints its error and fails the loop, not the script, through the same IOWriter path
  `[[ ]]` uses.
- `break` and `continue` unwind nothing themselves. They leave a `LoopJump { kind, levels }` in the
  shell environment and finish. Upstream already has the predicate every sequencing state (`Script`,
  `Stmt`, `If`, `&&`/`||`) asks before it starts its next child, `Interpreter::interrupted()`, added
  for Ctrl+C and script failure; a pending jump is one more reason to say yes, so `if`, `&&` and
  nested statement lists between the `break` and its loop fall away with no code of their own, and
  the loop consumes the jump (or decrements it and passes it on). The environment also counts the
  loops it is in, which is what makes `break` outside a loop a warning and lets a copy of the
  environment (subshell, substitution, pipeline member) decide whether it is still inside.
- The event loop. The shell's trampoline only returns to the event loop when something waits, and a
  body of builtins (`echo`, assignments, `[[ a == b ]]`) never does. The first version ran such a
  loop to its end in one go: the review measured a 10 ms interval timer that did not fire once
  during a 100,000-iteration loop, and soup's own `.timeout()` and `.kill()` from 2026-09-15 did
  nothing until the loop was over. Upstream's `yes` builtin has the same problem and solves it by
  re-queueing itself; `For` does the same every 128 iterations through a small boxed task
  (`ShellLoopYield`, on `enqueue_task_after_yield`, the queue upstream added for exactly this), and
  checks whether the script was stopped when it comes back. 2,000 iterations of builtins now give
  timers 15 turns, and `.timeout(200)` ends a loop of 100,000.

A review pass (one reader, the whole diff, with the debug build to run things) found no crash, leak
or unbalanced state in some sixty malformed inputs and every exit path of the loop (LSan clean,
file descriptors and RSS flat over 100,000 iterations), and four things that are fixed here: the
event loop point above, `break` inside `$( )` (it warned and carried on, bash ends the
substitution), an empty body being accepted, and a docs example whose comment promised more than
`|| break 2` does.

The work also ran into older bugs that loops make easier to meet. They are upstream's, reproduce
with stock Bun, and were reported through the hand-off instead of being fixed inside this patch.
Two matter enough to know about: a tab is not a word separator in Bun Shell's lexer, so a loop body
indented with tabs fails with `command not found: \techo` (so does a tab-indented `if`; this report
was picked up for a fix), and a comment at the end of a line swallows the newline, so
`for f in a b  # comment` joins `do` to the word list (`echo a # c` followed by `echo b` prints
`a echo b`). The others: a second builtin that reads an input which is already at its end never
finishes (`echo hi | (cat; cat)` with the builtin `cat` that Windows has by default, and so
`... | for i in 1 2; do cat; done`), and `echo *.{txt,md}` prints the two patterns next to the
matches. Glob matches are also not sorted, which a loop makes visible. The docs use spaces and
whole-line comments, and say that glob matches come unsorted and that a variable is one word
(`for x in $LIST` runs once, as everywhere in Bun Shell; interpolate an array or use `$(...)`).

Not done: `while` and `until` (the loop state and the yield task are most of what they need; they
also want `read`, and `exit` actually ending the script, which upstream's `exit` deliberately does
not, so `cmd || exit 1` in a loop does not stop it), `for x; do` over positional parameters,
redirecting a whole loop, and `$?`.

Rebase notes: 37 patches onto oven-sh/bun 6d504dd983, no textual conflict, nothing dropped, and one
break that git could not see. `dispatch.rs` asserts the number of task tags at compile time.
Upstream added a tag (`S3UploadWriterCollected`) and raised the number from 82 to 83; soup's `wc`
patch, which adds a tag of its own, had raised it from 82 to 83 as well. Both sides wrote the same
line, git merged it without a word, and the build failed because there are 84 now. Fixed in the
`wc` patch, where soup's tag comes from. Today's `ShellLoopYield` makes it 85. The patch does not touch lines other soup patches own
(the `interrupted()` change is a new line, the task tag sits apart from soup's, the tests stay
clear of soup-only builtins and skip the `kill()` test where `kill()` does not exist), so it
cherry-picks onto upstream with the count as its only conflict. `test/internal/source-lints/`
passes and the fork's three workflows were green after yesterday's push. A full run of
`test/js/bun/shell/` in the ASAN build had many timeouts in tests that start processes, on a shared
machine with a load average above 100. Run alone in a quieter moment, `kill.test.ts`,
`exec.test.ts`, `pipeline_stack.test.ts`, `file-io.test.ts` and `brace.test.ts` pass. What still
fails alone has no loop in it and fails for reasons of its own: `shell-hang.test.ts` gives a debug
build 700 ms to start, `commands/ls.test.ts` expects permission errors that root does not get, and
`shell-load`, `shell-leak-args`, `shell-blocking-pipe` and one `rm` test run out of time.

Files: `src/shell_parser/parse.rs` (`ast::For`, the reserved words, `parse_for_clause`),
`src/shell_parser/json_fmt.rs`, `src/runtime/shell/states/For.rs` (new),
`src/runtime/shell/builtin/break_continue.rs` (new), `src/runtime/shell/interpreter.rs` (`LoopJump`,
`loop_depth`, `loop_jump_pending`, the node table), `src/runtime/shell/dispatch_tasks.rs`
(`ShellLoopYieldTask`), `src/runtime/dispatch.rs`, `src/event_loop/ConcurrentTask.rs`,
`src/runtime/shell/{Builtin,IOWriter,mod}.rs`, `src/runtime/shell/states/{Pipeline,Async}.rs`,
`docs/runtime/shell.mdx`, `test/js/bun/shell/bunshell.test.ts`, `test/js/bun/shell/parse.test.ts`.

### 2026-09-24: `--watch-path` and `--watch-exclude`

`bun --watch` and `bun --hot` watch what the entry point imports and nothing else. A server that
reads its templates, its SQL or a config file with `fs` does not restart when one of them changes,
and the answer since v1.1.27 has been to import the file so that it lands in the module graph. The
opposite wish is as old: a file that is imported and must not trigger anything, because another
tool rewrites it while the server runs (a Vite build next to a `--watch`ed server restarts it in a
loop) or because it is client code the server only passes along. Both are oven-sh/bun#5278 (42
thumbs up, open since 2023). Node has `--watch-path`, Deno has `--watch=<paths>` and
`--watch-exclude`, and upstream has been taking Node's watch flags as they come
(`--watch-kill-signal` is recent), so the names are theirs:

```sh
# restart when a template or the config changes, although nothing imports them
bun --watch --watch-path ./views --watch-path ./config.json server.ts

# same, but reload in place: globalThis, the HTTP server and its connections survive
bun --hot --watch-path ./views server.ts

# --watch-path alone turns on --watch, as in Node
bun --watch-path ./views server.ts

# rerun the tests when a fixture changes
bun test --watch --watch-path ./fixtures

# another tool rewrites src/generated/ while the server runs
bun --watch --watch-exclude src/generated server.ts

# reload for server code, never for the client components it also imports
bun --hot --watch-exclude '**/*.tsx' server.ts

# Node's meaning of --watch-path: these paths and nothing else
bun --watch-path ./views --watch-exclude '!views/**' server.ts
```

`--watch-path` takes a file or a directory (recursive), relative to the working directory, and can
be repeated. Unlike Node, where the flag replaces the watching of imported modules, it adds to it,
which is what Deno does and what the issue asks for. The path does not have to exist, and neither
do the directories above it: a config file that is created later, or a `dist/client` that a build
makes, is picked up when it appears, and a directory that is deleted and made again
(`rm -rf dist && bun run build`) is watched again, under `--hot` too, where no restart would do it.
An editor that saves by renaming a temporary file over the target (vim, JetBrains, most formatters)
is seen every time, not only the first, and a symlink to a file is followed to its target. Changes
inside `node_modules` and `.git` below a watched directory are ignored, or every `bun install` and
every `git fetch` an IDE runs in the background would restart the process. `--watch-exclude` takes a
`Bun.Glob` pattern and applies to both kinds of file: an imported file it covers is never watched
(the entry point included), and a change below a `--watch-path` directory it covers is dropped. A
pattern is relative to the working directory (`../shared` works) or absolute, covers what it
matches and everything below it (`src/generated` is a whole directory, because that is what people
will type), and a leading `!` turns it around.

How it is built:

- The paths. `bun_watcher::Watcher`, the watcher behind `--watch` and `--hot`, is shaped around the
  module graph: one entry per file (on macOS one file descriptor per file), a 16-bit index, and on
  Windows nothing above the project root. A `--watch-path` is a plain tree of files, which is what
  the `fs.watch()` backend is for (inotify with new subdirectories followed, FSEvents,
  `ReadDirectoryChangesW`; recursive, anywhere on disk, no descriptor per file), and upstream
  rewrote that backend recently and says in its header that it is deliberately independent of
  `bun.Watcher` for exactly this reason. So `src/runtime/cli/watch_path.rs` creates `FSWatcher`s
  natively, with native host functions as listeners (`new_function_with_data`, the pattern
  `UpgradedDuplex` uses).
- Two watchers per path. `own` is on the path itself while it exists: recursive for a directory,
  and through the link for a symlink to a file. `above` is on the deepest directory above the path
  that exists, normally its parent, and only looks at events that name the next component on the
  way to the path. That is how a plain file is watched (a watch on the file is tied to an inode
  that a rename-save replaces), how a missing path is seen being created however many directories
  are missing, and how a directory that comes back gets a new recursive watcher. `own` is never
  kept across such an event, even when the path looks the same: the first version compared
  `(st_dev, st_ino)` and the review found that overlayfs, ext4 and xfs hand a recreated directory
  the inode number it had before. The watchers are held through `bun_jsc::Weak` on their JS
  wrappers, so closing one never touches freed memory however it went away.
- Every event. The `fs.watch()` backends drop an event that has the path and type of the one
  before it within a millisecond. For `fs.watch()` that hides the second `IN_MODIFY` of one write.
  For this feature it hid the `mkdir` of `rm -rf dist && mkdir dist` (both are `'rename'` of
  `dist`), after which nothing was watched: lost 3 times in 32 in the review's trials, 0 in 25
  after. `Arguments` of `FSWatcher` gets an `every_event` field that only this feature sets; the
  reloads it asks for are coalesced downstream anyway.
- The reload. The listeners run on the JS thread and call a new
  `hot_reloader::reload_from_js_thread`: under `--watch` that is `VirtualMachine::reload`, which
  runs the `--watch-kill-signal` handlers and replaces the process, under `--hot` it sets the
  existing `hot_reload_deferred` flag, which the run loop already turns into a reload once the
  entry point has settled, the way it does for a change that arrived during a pending top-level
  await. A file the import watcher already has on its list is left to it, so a watch path that
  covers imported files does not reload twice.
- The excludes live in one place every producer goes through. Files reach the watcher from the
  module loader, the transpiler store, the bundler, the resolver and the test runner, all through
  `Watcher::add_file`, so the check sits in `append_file_maybe_lock` and answers
  `FdOwnership::Caller`, the answer a caller already gets on Windows for a file outside the project
  root. The same `Watcher::is_excluded` is asked by the `--watch-path` listeners, so the two halves
  cannot disagree about what a pattern means. A pattern is turned into one absolute glob when the
  watcher is set up (`src/watcher/exclude.rs`: `./` and `..` resolved against the working
  directory, whose own glob characters are escaped; backslashes are separators on Windows) and
  matched against the absolute path only. Matching the relative path as well, as the first version
  did, makes a negated pattern exclude everything, because one of the two forms always fails to
  match. The entry point has reload paths of its own in the hot reloader that go by its hash and
  not by the watchlist, so an excluded entry point clears that too. `bun_watcher` gains a
  dependency on `bun_glob` (no cycle: both sit on `bun_core`/`bun_paths`/`bun_sys`). Without the
  flag the cost is one `is_empty()` per newly watched file.
- `bun test`. Works under `--watch` in every mode. `--isolate` closes what a test file left open
  together with the global it retires, `fs.watch()` watchers included, so `watch_path::restart` arms
  them again after each swap, in the new global. With `--parallel` the coordinator never swaps its
  global and nothing is lost.

A review pass (five readers with the debug build, one per area, and a skeptic who re-ran every
claim) confirmed 25 findings against the first version, none of them in the memory handling and
most of them in what the feature promised: the two ways a recreated directory was lost under
`--hot` (above), a symlinked file and a nested path with a missing parent that were never watched,
negated globs, `..`, escaped brackets and a working directory of `/` in exclude patterns, an
excluded entry point that restarted anyway, a panic on a path longer than `PATH_MAX` (both joins
are the checked kind now), a double reload, and three test assertions that could not fail: "the
excluded file does not restart the process" passed with the exclude flags removed, because one
restart picks up every change made before it. Those tests now wait for something only a process
that was not restarted can say: the fixture names its run and prints a line every few milliseconds
once it sees the new contents, and the test waits for the third line of the run that was current
before the write. With the flags removed they fail.

Four bugs in upstream turned up and were reported through the hand-off instead of being fixed
here, with one exception. On Windows, `fs.watch()` keeps one libuv handle per directory and ignores
`recursive` when a second watcher asks for the same directory, so whoever comes first decides for
everyone (stock Bun: `fs.watch(dir)` then `fs.watch(dir, { recursive: true })` never reports a
nested file). This feature puts a plain watcher on the parent of every path, usually the project
root, before user code runs, which would have silently broken a script's own recursive watcher
there, so this commit carried a six-line fix (the key gets the flag, as on POSIX) and a test for
it until upstream keyed the handles the same way in oven-sh/bun#48960. Since the rebase of
2026-11-15 the commit has neither. Reported only: the duplicate suppression above folds a
delete and a create into one `'rename'` where Node delivers two; on macOS the FSEvents prefix match
has no path-boundary check, so by reading, a watcher on `views` also hears about `views2/` and
`views.bak`, which would make `--watch-path views` reload for them (not confirmed, no macOS machine);
and `bun --conditions build main.js` runs `bun build`, because command detection skips options
without knowing which ones take a value, so `bun --watch-path test server.ts` runs `bun test` (the
docs say to write `./test`; that report was not picked up).

Verified on Linux and on Windows Server 2019 (built there on top of plain upstream `main`: the
patch applies without the rest of the stack, and the ten new tests pass on both, the symlink one
skipped on Windows). macOS is only type-checked (`cargo check` for `aarch64-apple-darwin`) and
reasoned about from the FSEvents backend. `test/js/node/watch/` passes on Linux and
`fs.watch.test.ts` on Windows with the backend change. Since the rebase of 2026-12-02, onto
oven-sh/bun#49254, the Windows backend is upstream's reader of directory changes without libuv:
every watcher has a directory handle of its own, and `every_event` turns off the one suppression
left there, of a repeated event within a batch of changes. That port is type-checked for Windows
and has not been run there.

Not done, and known: a change to a `--watch-path` is noticed on the JS thread, so a script that
blocks the event loop is restarted by an edit to an imported file but not by these until the loop
turns again. Serial `bun test --isolate` can miss a change that lands while one test file hands
over to the next, or during a file that never yields to the event loop; making that exact needs
native (not JS-bound) handlers in the `fs.watch()` backend, which is also what would lift the first
limit. No `bunfig.toml` section yet (`[watch]` with `path` and `exclude` is the obvious shape), no
`bun build --watch` support, no `.gitignore` awareness, and FreeBSD's kqueue backend reports no file
names, so a single-file path there reloads on any change next to it and misses saves in place.

Rebase notes: 38 patches onto oven-sh/bun 8d36bff512, no conflicts, nothing dropped, the fork's
three workflows were green after yesterday's push. The patch touches no line another soup patch
owns (its tests sit at the end of `watch.test.ts`, away from the `.env` tests of 2026-08-23, and
the `--hot` tests live there too because `hot.test.ts` only imports `tempDir` through that earlier
patch), and was built and tested on Windows without the rest of the stack.

Files: `src/runtime/cli/watch_path.rs` (new), `src/watcher/exclude.rs` (new),
`src/watcher/{Watcher.rs,lib.rs,Cargo.toml}`, `Cargo.lock`, `src/jsc/hot_reloader.rs`
(`reload_from_js_thread`, `ImportWatcher::{is_excluded,is_watching_file}`,
`HotReloaderCtx::watch_exclude_patterns`), `src/runtime/node/{node_fs_watcher,path_watcher,win_watcher}.rs`
(`every_event`), `src/runtime/cli/{Arguments,mod,run_command,test_command}.rs`,
`src/options_types/context.rs`, `docs/runtime/watch-mode.mdx`, `docs/snippets/cli/run.mdx`,
`docs/test/runtime-behavior.mdx`, `test/cli/watch/watch.test.ts`.

### 2026-09-25: `bun install` merges a `bun.lock` with git conflict markers

When two branches change dependencies, `git merge` leaves `<<<<<<<` in `bun.lock`. Bun read the file
as JSON, failed on the first marker, printed `warn: Ignoring lockfile` and resolved the project as if
it had never been installed. Every dependency moved to the newest version its range allows, the
ones that no branch had touched included, and the install exited 0. With `--frozen-lockfile` the
same file ended in `error: lockfile had changes, but lockfile is frozen`, which says nothing about
the cause. npm, yarn and pnpm read a conflicted lockfile and merge it. For Bun that is
oven-sh/bun#17717, and the workaround in that issue (`git checkout main -- bun.lock`, then
`bun install`) gives up the versions of one side. Now:

```sh
git merge feature
# CONFLICT (content): Merge conflict in bun.lock
# resolve package.json by hand, leave bun.lock as it is

bun install
# note: bun.lock contains git merge conflict markers, using the merge of both sides

git add bun.lock
```

What the merge does:

- A package that one side has is kept, at the version that side locked.
- When the sides have two versions of a package at one path of `node_modules`, the higher version
  keeps the path, and what is below that path is taken from the side of that version. A dependency
  whose range does not take the version gets the one that its own side locked.
- When the sides have two ranges for a dependency (`^1` and `^2`), two values for an entry of
  `overrides` or `catalog`, or the dependency in two groups, package.json says which is right, as
  on every install. The packages of both sides stay in memory until it has been read, so the
  dependency gets the version that the side with that range locked.
- The registry is asked for a dependency that has a package on neither side, and for the manifest
  of a dependency that package.json has with another range than the merge. The resolver reads a
  manifest before it takes a package, also one that the lockfile has. For two branches that add
  one dependency each, that is no manifest request at all. bun 1.4.3 asks for one per package on
  the same files (3 of 3 in the test) and moves `kept` from 1.0.0 to 1.1.0.
- `overrides`, `catalog`, `catalogs`, `trustedDependencies` and `patchedDependencies` are the union
  of both sides, ours on the same key. package.json decides here too.
- The markers of `merge.conflictStyle = diff3` and `zdiff3`, a longer `conflict-marker-size`,
  `\r\n` line ends, and the longer markers that git leaves in the base of a merge with two
  ancestors are read.

What it does not merge, because bun cannot know which side is right: two tarballs or two
integrity hashes for one package, and two packages at one path of which one is a tarball, a git
repository or a folder. A side with a `lockfileVersion` that this bun does not read, markers that
do not pair up, and a side that is not a lockfile are left alone too. Such a file gets what it got
before (the parse error, `Ignoring lockfile`, everything resolved again), and one line more:
`note: bun.lock contains git merge conflict markers that bun cannot merge: one package has two
tarballs or two integrity hashes (kept@1.0.0)`.

What the commands do, each one run on a conflicted lockfile:

| Command                                                            | With markers in `bun.lock`                                                                                                                  |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun install`, `bun add`, `bun remove`, `bun update`               | merge, resolve what is open, save                                                                                                           |
| `bun install --frozen-lockfile`, `bun ci`, `--production`          | `error: bun.lock contains git merge conflict markers, but lockfile is frozen`, exit 1, nothing written                                      |
| `bun install --dry-run`, `--no-save`                               | use the merge, say that `bun.lock` is not saved                                                                                             |
| `bun pm ls`, `bun pm hash`, `bun why`, `bun outdated`, `bun audit` | read the merge and say so. When a dependency has no package in it: the error of before, and `note: ... Run bun install to merge both sides` |
| `bun dedupe`, `bun pm trust`, `bun audit fix`                      | refuse, `note: run 'bun install' first`                                                                                                     |
| `bun prune`                                                        | as before: the parse error, exit 1                                                                                                          |

How it is built:

- Where. `Lockfile::load_from_dir` is the one reader of `bun.lock` for every command, and a marker
  line can never parse as JSON (not in a key, not in a value, bun writes every string on one line).
  So the merge hangs off the arm that handles the parse error, and a lockfile that parses does
  nothing new: no scan for markers, no extra pass. What a clean load and a clean install pay is one
  `usize` read for the log position, one byte for the new `LoadResultOk::merged_conflict` (it sits
  in padding, a `const` assert holds `LoadResult` at three words), one more argument to the text
  loader, and in `install_with_manager` four branches on that byte and one empty map on the stack
  (two empty `Vec`s, no allocation). These counts are from reading the code. They are not
  measured: there is no release build of this commit, and `valgrind`, `perf` and `strace` are not
  installed where it was written.
- Two documents, one union (`src/install/lockfile/merge_conflict.rs`). The lines outside the hunks
  plus the lines of one side make the document of that side. Both are parsed with the lockfile's
  own JSON parser, so a hunk can cross any line of the file. The union is written row by row. A
  row is always taken whole from one side, its tarball and its hash never mix.
- Who keeps a path. For each key of `"packages"` the union knows the row of each document. The
  higher version keeps the key, and only the document of that row can fill the keys below it: the
  `node_modules` of a package belongs to the version that is installed there. The first version
  decided key by key. The review read from the code what that does: the `outer/leaf` that ours has
  for `outer@1.0.0` ends below the `outer@1.1.0` of theirs, and a nested row with `"bundled": true`
  makes a dependency of the other version bundled, which means never installed.
- The rows that do not keep their path are kept too. They move to a key below `:ours/` or
  `:theirs/`, with everything their document has below them. A `:` is not valid in a package name,
  so no dependency reaches such a key by path, and the package is in the graph with its own
  dependencies bound as its side had them.
- The loader gets `LoadMode`. `Recover` leaves a required dependency without a row unbound where
  `Strict` fails the load. It is read in the three arms that return an error today, after
  `may_stay_unresolved`, so the strict path has no new branch. Only the merge passes `Recover`.
- Every dependency is checked against its range, not only the rows of the hunks: in real merges
  most wrong bindings are outside the hunks, where git merged lines on its own. A dependency whose
  package does not fit goes to the version that lost the path to that package, which is what its
  side had locked, else to the highest package of the merged graph that fits, else to the
  resolver. The check has to know what bun binds out of range on purpose, or a merge turns a
  correct lockfile into work for the registry: peers, bundled dependencies, overrides (scoped ones
  too) and catalogs (through `dedupe::effective_npm_range`, shared with `bun dedupe`), two rows of
  one owner that share a folder, workspaces, optional dependencies that the registry has nothing
  for, and a plain dependency that follows an `npm:` alias of its own name. That last rule is the
  resolver's, and the merge asks the part of it that a lockfile alone can answer
  (`Group::is_satisfied_by_a_bound_of`, see the re-port note below).
- Two purposes. A command that reads the lockfile (`Purpose::Read`, the 18 call sites that load
  with `::<true>`) gets a merge only when it is complete. It is printed with the lockfile's own
  stringifier and loaded again with the strict loader, so what the command sees is what a load of
  the saved file gives. `install_with_manager` (`Purpose::Install`, through the one new entry
  `Lockfile::load_from_cwd_for_install`) gets the graph as it is, with the packages that lost
  their path and with dependencies that have no package. It compares with package.json first, the
  resolver takes the lost packages where package.json asks for them (`Lockfile::get_package_id`
  prefers a package of the lockfile), and `clean_with_logger` drops the rest before the save, as
  it does after `bun remove`. `load_from_cwd::<false>` (pack, publish, prune, the lockfile
  printer, 5 call sites) never merges. The auto-install of `bun run` moved to `::<false>`: it is
  reached only when `bun.lockb` is there, so the only thing it loses is a migration that could
  not happen.
- Dependencies without a package. `install_with_manager` hands them to the resolver after the diff
  with package.json, next to the loops that do the same for changed overrides and catalogs. The
  resolver does not look at the dependencies of a package that it takes from the lockfile, and in
  a merge such a package can have one without a package. So after the resolver is done the open
  dependencies of what it reached are handed over again, until there is none that is new.

Numbers, all from the debug build of this commit:

- A conflict hunk with the same row on both sides was put into each of the 51 `bun.lock` files of
  the repository. The merged load binds 15,832 dependencies. None differs from the clean load.
- The same for 20 lockfiles that bun wrote for shapes that are hard for a range check (aliases,
  overrides, peers outside their range, optional dependencies without a version, workspaces that a
  range binds): 69 dependencies, none differs.
- 134 conflicted merges were replayed from the history of bun's own `bun.lock` and `test/bun.lock`
  (commits off `main` that touch a lockfile, merged with `git merge-file` into `main` as it was 7
  to 224 days later). 113 load for a command that reads, with 280,985 dependencies. 246,840 of
  them have a range that a version can answer: none is outside it, and no required dependency is
  without a package. 21 do not load for a reader: in 20 a dependency has a package on neither
  side, which `bun install` resolves, and one has a folder and a package of the registry at one
  path. In these merges 338 paths have two versions. For 54 of them git wrote the row of one side
  into a hunk and took the row of the other side outside of it, so the document of a side has
  two rows for one path and its own is the one that the other document does not have.
- Tests: 70 in `test/cli/install/bun-lock.test.ts`. They spawn about 80 processes, and one of
  them is `git merge-file`. With the debug build of this commit 70 pass. With bun 1.4.3-canary.1
  66 fail. The 4 that pass pin what did not change: a lockfile without markers that lacks a
  package, `bun pm pack`, and markers in package.json.

Other suites, on the debug build of this commit with `--timeout 120000`: the 110 tests of
`bun-lock.test.ts` pass, and so do 2,160 of 2,172 tests in 33 other files of `test/cli/install`,
the ones that load a lockfile most (lockfile-only, lockfile-version-2, config-version, frozen
lockfiles, catalogs, overrides, update, workspaces, isolated-install, hoist, add, remove,
bun-lockb, pm, why, licenses, scan, link, patch, publish, prune, pm-diff, dedupe, audit,
lifecycle scripts). None of the 12 that fail loads a lockfile with markers. 3 run a lifecycle
script that does not find `node` or `bun` with the debug binary, and 1 compares an output into
which the debug build prints an error trace. They pass with bun 1.4.3. 2 fail with bun 1.4.3
too. 6 in `bun-patch.test.ts` were a use after free in the `engines.bun` patch of 2026-08-27,
which is repaired in that patch (rebase notes). The other files of the directory were run on the
first version only (bun-install-registry, bun-install and 11 more, with no failure but timeouts
and hosts that the network here blocks) or not at all (bunx, migration and 20 smaller ones).

A review pass (five readers, one per area: the text of the union, the range check, the commands,
memory and panics, tests and docs) read the first version without running it and came back with
44 findings, 35 when the ones that two readers had are counted once. Each came with the files and
the command that show it. 32 led to a change. Where that changes what bun does, a test was made
from the input of the finding, with two exceptions: the time to merge two long arrays, and the
`configVersion` that a command that only reads gets. 3 changed nothing: an optional dependency
outside its range, the commands that read the lockfile before they install (both under "Not
done"), and the hunks with two equal sides in the tests, which git does not write and which send
a lockfile through the merge as it is. The findings that changed the design, as the readers
saw them in the code (one was run against the first version, and it says so):

- The union decided who keeps a path key by key. What is below a path has to come from the side
  whose package keeps it (above).
- A merge without open dependencies was printed and loaded again before package.json was read,
  which dropped the packages that had lost their path. When package.json kept the range of that
  side, the registry was asked and the newest version came in. Now the install gets the graph as
  it is.
- The printed merge always said `"configVersion": 1`, because the printer takes that from the
  options and no command has set them when the lockfile loads. A project at configVersion 0
  with workspaces would have changed from the hoisted to the isolated linker by merging. The
  value of the sides is put back after the second load, and the install does not print at all.
- A peer dependency spoke for a dependency of the same name and owner that was outside its range.
  A dependency that one side had moved to another group was two rows of one folder, and the row
  that fit spoke for the one that did not.
- A range stayed with a tarball or a git repository that the other side had at the path.
- The resolver took a package that had lost its path and did not look at its dependencies, and
  the install ended in `failed to resolve`.
- `lockfileVersion` 0 with a workspace that has no row ended in an index out of bounds in the diff
  with package.json. A side with a `lockfileVersion` of a later bun was merged at the version of
  the other side, without a word.
- `leaf: npm:real@latest` with an override for `leaf` lost its package to the override in every
  merge: `dedupe::effective_npm_range` looks for the override under the name of the dependency
  and the resolver under the name of the package. This one was run first, and it held. The
  merge does not check such a dependency now. `bun dedupe` has a guard of its own and is not
  affected.
- A merge that fails after the loader has read the overrides left their `npm:` aliases in
  `PackageManager::known_npm_aliases`, as positions in a text that is gone. The map is put back.
  The reader wrote that a lockfile without markers has the same problem in upstream. It has:
  see below.
- The notes. `bun update --recursive` printed `Run bun install to save it` and then saved,
  `bun pm trust` printed `reading the merge` and then refused, and `--lockfile-only --dry-run`
  printed `bun.lock is not saved` and then saved (that it saves is upstream's). The commands that
  read print the note for reading now, and the loader prints only why it does not merge.
- Tests that could not fail. In every test the value that had to win was the one of theirs. Three
  tests checked the requests to the registry with the manifests of their first install in the
  cache. No test had a base in a diff3 hunk that would change the result if it leaked into a side.
  The test for optional and peer dependencies compared the saved lockfile, which cannot show
  them. It installs with the isolated linker now and compares with the same lockfile without
  markers.

The tests of these findings pass on this commit. They were not run against the first version,
which was never pushed, so "fails without the fix" is shown for the released bun only.

The rework was wrong once, and the replay of the 134 merges showed it: the first rewrite of the
path rule took a document with two rows for one path for damage, and 15 merges that the first
version had taken were refused.

One bug in upstream turned up and went to the hand-off, with a test that fails on bun 1.4.3. A
`bun.lock` without any marker that fails to load after its `overrides` were read (a row without
a hash is enough) leaves the aliases of those overrides behind. bun ignores the lockfile, and the
install that follows gives `kept@^1.0.0` the alias of an override that package.json does not
have. Its name is a position in a buffer that is gone, so bun asks the registry for `/` and ends
with `error: kept@^1.0.0 failed to resolve`. This commit puts the aliases back only around its
own loads. The loads of upstream are left for upstream's fix.

Not done, and known:

- An optional dependency that is bound to a package outside its range stays there when the merge
  has no package that fits. In a lockfile that bun wrote that means the registry had nothing, and
  a load without markers binds it the same way. After a merge it can also be what git left of a
  row that one side had. The resolver is not asked.
- A dependency on a tarball or a git repository is not checked against the package it is bound
  to. Two such packages at one path end the merge, but a range line and a row that git merged
  from two sides on its own get past it.
- `bun pm ls` and the other reading commands fail on a merge that lacks a package, and so do the
  commands that read the lockfile before they install: `bun update --recursive`, `bun update` with
  a pattern, `bun update -i`, `bun patch --commit`. `bun install` and a plain `bun update` merge
  the same file. The note says to run `bun install`.
- `bun dedupe`, `bun pm trust` and `bun audit fix` refuse a conflicted lockfile. They could merge
  first.
- When the sides have two `lockfileVersion`s, the merge loads at the later one and, when a row does
  not pass its checks, at the earlier one, and the saved file keeps the version that loaded. A row
  with a tarball outside the registry and no hash, which version 2 turns away, stays in the
  lockfile this way when it comes from a side that is still at version 1. That is what a clean
  merge of that side gives too. It is a choice for the bun team to look at.
- Conflict markers in `package-lock.json`, `yarn.lock` and `pnpm-lock.yaml` when bun migrates them.
  `bun.lockb` is binary and has no markers.
- A dependency that a clean merge (no markers) left with a package outside its range. That needs
  the check on every load, which every install would pay for. Upstream has it open as
  oven-sh/bun#43795 and oven-sh/bun#43375, and this patch stays out of its way: the check is one
  function and runs only after a conflict.
- Not run on Windows or macOS. The code has no branch for a platform, and the `\r\n` test runs on
  Linux.
- The tests spawn about 80 processes of the debug build and take 18 seconds on a calm machine.
  The machine this was written on ran at a load average of 120 to 640 from other work. In some
  runs there, up to 12 tests went over the default timeout of 5 seconds. With `--timeout 120000`
  all pass in every run.

Rebase notes: 39 patches onto oven-sh/bun 29d9638da3, one conflict, nothing dropped, the fork's
workflows were green after the push of the day before. The conflict was in
`src/runtime/jsc_hooks.rs`: upstream 4227e466c4 added a line right below the block that the
`bytes` loader patch of 2026-09-10 adds, and both are kept. This entry landed a day after its
date. The design review of where the merge should live took nine hours, and the review of the
first version found enough to write the path rule and the install flow again.

One earlier patch changed. The `engines.bun` check of 2026-08-27 read the range from the tree
that the package.json cache keeps. `bun patch` in a workspace package edits the root
package.json and puts the new text into the cache entry, and the tree still points into the old
text. AddressSanitizer reported the read after free in six tests of `bun-patch.test.ts` while
the suites ran for this entry. The check reads the range from the parse that
`install_with_manager` makes of the file now. The change is folded into the commit of
2026-08-27, so the commits from there on have new hashes.

The patch applies to upstream `main` without the rest of the stack (`git apply --check` on
29d9638da3). It was built and tested on top of the stack only. It shares six files with earlier
soup patches and none of their lines.

Re-ported on 2026-10-15. The stack was pushed without this patch for a few hours that day: the run
that added `Bun.unescapeHTML()` dropped it in its rebase, as a port that would be a rewrite. A
second run of the same day had set it aside too, tried it at the end, and found that it is not one.
oven-sh/bun#44968 rewrote most of what this patch hooks into (the loaders, `bun outdated`, `bun
audit`, `bun pm trust`, `bun pm pack`, the alias and override rules of the resolver), so the hooks
were applied again by hand on the new code. `merge_conflict.rs` is as it was but for what upstream
now does itself. The text loader no longer records `npm:` aliases: it takes the manager read-only,
and `known_npm_aliases` holds the text of an alias, not positions in a buffer. So the map is not put
back after a merge that fails, and the upstream bug that is described above is gone. The resolver's
alias rule has more conditions than the loop it replaced (the ranges have to intersect, the manifest
of the alias is asked, a rule of `overrides` for the dependency wins), so the shared
`follows_npm_alias` is gone, and the merge asks `Group::is_satisfied_by_a_bound_of`, the first of
those conditions. That is the wider question, so the merge moves fewer dependencies on its own and
the resolver decides the rest. `--lockfile-only --dry-run` no longer saves upstream, so it gets the
note that `bun.lock` is not saved. `bun pm pack` and `bun publish` no longer read `bun.lock`, which
leaves `bun prune` as the command that fails on the markers as before. `bun pm ls` lists what is on
disk and wants a `node_modules`, so the test of a command that only reads uses `bun pm hash-string`.
Two tests changed what they expect with upstream: a rule of `overrides` for the package that asks
now wins over an alias that an override declares, and an exact version that the lockfile has needs
no manifest. One test went (`bun pm pack does not merge`) and one became a row of another, so there
are 69. All pass on the debug build, and so do the 317 tests of the whole file with `--timeout
120000` (at the default 5 seconds, 61 and 105 of the tests of that file timed out in two runs on
this machine, all of them upstream's own and none of them a test of this patch).

Files: `src/install/lockfile/merge_conflict.rs` (new), `src/install/lockfile.rs`
(`load_from_cwd_for_install`, `LoadResultOk::merged_conflict`, the parse-error arm),
`src/install/lockfile/bun.lock.rs` (`LoadMode`),
`src/install/PackageManager/install_with_manager.rs` (`report_merged_conflict`, `OpenEdges`),
`src/install/PackageManager.rs` (`load_lockfile_from_cwd_or_exit`), `src/install/dedupe.rs`,
`src/runtime/cli/{package_manager_command,outdated_command,pm_trusted_command,audit_command}.rs`,
`src/install/{migration,pnpm,yarn}.rs` (the new field), `docs/pm/lockfile.mdx`,
`docs/pm/cli/install.mdx`, `test/cli/install/bun-lock.test.ts`.

### 2026-09-26: `collectCoverageFrom`, coverage for the files that no test loads

`bun test --coverage` reports the files the tests loaded. A source file that no test imports is not
in the table and not in `lcov.info`, lowers nothing, and passes every `coverageThreshold`, so the
report of a project with one test file and a hundred untested modules can say 100%. That is
oven-sh/bun#5928 (93 upvotes, open since 2023, the most of any coverage issue), and the workaround in
the thread is a test that imports everything, which runs every module's side effects and calls the
result 40% covered. Jest has `collectCoverageFrom`, Vitest `coverage.include`, c8 `--all`. The name
and the rules here are Jest's, since the `[test]` section already speaks Jest
(`coveragePathIgnorePatterns`, `coverageThreshold`):

```toml
[test]
collectCoverageFrom = ["src/**", "!src/generated/**"]
```

```sh
bun test --coverage
# -------------------|---------|---------|-------------------
# File               | % Funcs | % Lines | Uncovered Line #s
# -------------------|---------|---------|-------------------
# All files          |   33.33 |   33.33 |
#  src/billing.ts    |    0.00 |    0.00 | 1-4,7-19,22
#  src/cart.ts       |  100.00 |  100.00 |
#  src/legacy/tax.js |    0.00 |    0.00 | 1-2,5-9
# -------------------|---------|---------|-------------------

# the same list for one run; it replaces the one in bunfig.toml
bun test --coverage --collect-coverage-from 'src/**' --collect-coverage-from '!src/generated/**'
```

With the list set the report is about exactly the files the list names. A file that nothing loaded
is in it with no line and no function covered, counts towards `All files` and has to pass
`coverageThreshold`; a file that a test loads and the list does not name is left out. Patterns are
relative to the directory `bun test` runs in, are asked in order, and the last one that matches
decides; `!` takes files out, and a list of only `!` patterns names everything none of them takes
out. `node_modules`, `coverageSkipTestFiles`, `coveragePathIgnorePatterns` and the ignore comments of
2026-09-16 apply to the new rows as they do to the old ones. Without `--coverage` the list does
nothing, and without the list nothing changes.

Where it lives and how a row is made was decided before any code was written, by a design review
that put six designs next to each other (the mechanism of the closed community PR
oven-sh/bun#27694, which counts physical lines, among them):

- One place. The serial runner and the `--parallel` coordinator each collected their reports and
  called the printer. Both now hand them to one function, `finish_coverage_reports`, which is the
  only caller of the printer, and with a list set that function first makes the reports complete
  (`src/runtime/cli/test/CoverageInclude.rs`). It runs once per run in the process that prints,
  after the workers' reports are merged, where the command line, `bunfig.toml` and `--config` are
  all known. Workers do not know of the list and no flag is forwarded to them, so serial,
  `--isolate` and `--parallel` apply one list in one way. A run without the list pays one
  `is_none()`.
- The file is not loaded. It is read, parsed and printed the way the module loader does it (a copy
  of the VM's transpiler, as the transpiler thread pool makes one, with macros off and without the
  transpiler cache, the watcher or the linker), so code in it never runs: the test suite has a
  never-loaded file that calls `process.exit(3)`.
- Lines come from the source map. The printed text counts as one block that never ran, and the
  converter that loaded files go through maps it to lines. So the lines are the lines that have
  code; comments, empty lines and types are not among them, and a file with nothing else (a
  `.d.ts`, a module of interfaces, an empty file) has no row. The source map is kept next to the
  file for the length of the call and is not stored where the loader stores its maps.
- Functions come from JavaScriptCore, without running anything. A new read-only C++ function
  parses the printed text and generates the bytecode of the top level only
  (`recursivelyGenerateUnlinkedCodeBlockForModuleProgram`, which `bun build --bytecode` already
  uses), and lists the ranges JSC registers when it loads a file: the source's own range and the
  function declarations and expressions of the top-level code, and for CommonJS those of the
  wrapper function. That is the count of a file that a test imports without calling anything,
  as long as the import itself calls nothing with functions in it; a test compares the two for
  nine shapes of file. It happens in the thread's bytecode VM, not in the VM that ran the tests,
  which a guard frees when the last file is done.
- A function that never ran makes a loaded file count every line from its first to its last,
  comments and empty lines too. That widening is not applied to a file that nothing loaded: its
  lines are already known from the whole text, so they are the lines a run of the whole file would
  report (the same test checks that none is missing and none is a comment).
- What is looked for. The walk starts below the directory each pattern begins with (`src` for
  `src/**/*.ts`, the root for `**/*.ts` or a list of `!` patterns), does not enter `node_modules`
  and `.git`, and keeps the files Bun reads as JavaScript or TypeScript by their extension. A
  `.vue` file that a plugin would load is left out without a word: a list like `src/**` names
  every stylesheet and image too.
- One row per file. A file is known by device and inode, so one that a test imports through a
  symlinked directory, or that the walk finds a second time through a link, has the one row of
  the file that was loaded and not a second one at 0%.
- The root is the directory the run started in, taken before the first test file runs. A test that
  calls `process.chdir()` does not move what `src/**` means or how the rows are spelled.
- Files that nothing loaded are added when the run ran at least one test file and got to its end.
  An empty `--shard` or a `--changed` that selects nothing loads nothing and exits 0 today, and
  would fail any threshold if every source file turned up at 0%; a run that `--bail` or a crash
  cut short does not know what the rest would have loaded. Those runs, and every run with
  `--changed`, get the loaded files filtered by the list and nothing else. Under `--parallel`,
  Ctrl-C during the pass stops it between two files and exits with the signal's code.

A file the list names that Bun cannot transpile (a syntax error, a call to a macro) gets one line
and no row, and the exit code stays what it was, which is what Jest and Vitest do. A list that
names no file at all gets a line too, since an empty report passes every threshold:

```
warn: Failed to collect coverage from src/draft.ts:12:3: Unexpected }
warn: No file matches collectCoverageFrom
```

A review pass on the first version (six readers, one per area, each with the debug build, and one
skeptic per finding who had to make it happen again before it counted) reported 43 findings and
confirmed all of them. What they changed:

- A crash. A `// @bun` file, or any file under `coverageIgnoreSourcemaps`, whose last line holds a
  function and has no newline made the converter index a slice at `u32::MAX`. Upstream panics the
  same way when a test imports such a file (reported through the hand-off); the guard the
  source-map arm already had is now in the other arm too, since this feature hands it files that
  nothing ever loaded.
- Which file is which. The first version asked the resolver how the loader would spell each file
  the walk found. The resolver answers from directory listings it cached earlier in the run, by
  lowercased name, and rewrites `x.js` to `x.ts`: a file a test wrote during the run had no row, a
  valid `c.ts` next to a new `c.js` was parsed as JavaScript and warned about, and `util.ts` next
  to an imported `Util.ts` was dropped in a serial run and reported under `--parallel`. A file is
  now known by device and inode, the loaded ones and the found ones alike, so a path through a
  symlink or in another case is the same file, and the row has the path the walk found.
- What the walk finds. The glob walker silently finds nothing for a pattern with a `/` inside
  braces (`{src/generated,lib}/**`) and gives up at the first directory it cannot open, so a
  `coverageThreshold` that should fail passed. The walk now takes `**/*` below the directories
  the patterns begin with, goes on after a directory that cannot be read (with a warning), and
  the matcher that judges loaded files judges every file found.
- What has a row. A module of types that ends in `export {}` had a row of one uncovered line and
  failed thresholds; that is decided on the syntax tree now (no statement but types, directives
  and empty exports). `*` matched the `..` of a file outside the project, which kept a loaded
  file from there in the report: a path outside the root is in no list.
- `lcov.info` could not be written (ENOENT, exit 1) after a test changed directory, because the
  directory was made relative to the new one and the file opened relative to the old one.
- Memory. The line table of every file leaked (LeakSanitizer), and JSC's parser cache kept the
  text of every file until the pass ended (27 MB to 196 MB for 2,000 files of 70 KB). Both are
  freed per file.
- A hang that is not this feature's, and that it must not add: JSC's parser takes time and
  memory without end for an array or object literal nested past its stack limit (about 5,600
  levels in a release build; `import` of a file with a literal 5,000 deep does not finish on
  upstream either). The pass refuses a text with literals nested more than 256 deep, with a
  warning.
- Ten sentences in the docs that were not true, among them that the function count equals that
  of an imported file (it is the count of the top-level code; a function that runs during the
  load adds the ones inside it), that the patterns are Jest's (the order rules are; the globs are
  `Bun.Glob`'s, and `<rootDir>/` and `./` in front of a pattern are now read), and what a run
  stopped by `--bail` prints.
- Tests that could not fail: the symlink test passed with the spelling step taken out, the
  `.d.ts` fixture had no row under any name, nothing covered the ignore comments,
  `coverageIgnoreSourcemaps`, `// @bun`, the order of the warnings, the errors for a bad list, or a
  `--parallel` run that `--bail` stops. Fifteen tests now; each fails on released Bun.

Left as found: for a file without `import`, `export`, `require` or `module`, the kind of module
decides whether Bun's CommonJS wrapper counts as a function. The pass goes by the extension and
then by `"type"` in package.json; the loader's `import` path goes by package.json alone and its
`require` path by the extension, so `lcov.info` can say `FNF:2` where a load says `FNF:3` (the
table and the thresholds are not affected). A syntax error that only JavaScriptCore finds (an
invalid regular expression) is warned about without its line. Under `--parallel --config`, the
workers read `bunfig.toml` and not the file `--config` names (upstream, reported), so a file a
worker left out for a reason of its own shows up as never loaded.

Cost, on a release build of this tree (Linux x64, a shared machine with a load average near 500, so
wall time is rough; `strace`, `perf` and `valgrind` could not be installed): the best of 20 runs
over 1,000 files that nothing loaded (50 lines and 3 functions each) took 262 ms with the list and
14 ms without, which is a quarter of a millisecond a file; the medians on that machine were 789 and
183 ms, and peak memory was 4 MB higher. A run without the list reads no file and no directory it
did not read before. In the binary the new code is about 30 KB by the linker map
(`finish_coverage_reports` with what is inlined into it 19 KB, `Report::never_executed` 3 KB, the
C++ reader 2 KB, the sort 4 KB); there is no build of the tree without the patch to give the exact
difference.

Not done, and known: files loaded only in a `Worker` or a child process are files that nothing
loaded (they already have no row today). With `--changed` the pass is skipped where Vitest narrows
it to the changed files; that needs the changed set out of `ChangedFilesFilter`. A run of zero test
files prints no report where Vitest prints one at 0%, which needs a decision on
`--pass-with-no-tests` against `coverageThreshold` first. Each `--shard` job reports the files it
did not load at 0%, so an `lcov.info` merged from shards can keep a few lines of a covered file at 0
(the lines of a never-loaded record are those of the whole text, about 4% more than a load reports).
A `// @bun` file is reported by the lines of its text, the pragma's line included. The pass is
serial on the main thread, and under `--parallel` Ctrl-C is only seen between two files. And whether
a file that does not transpile should fail the run instead of warning is a question for a
maintainer: upstream's review rules say that what the user asked for by name fails loudly, Jest and
Vitest say otherwise, and it is one branch either way.

Rebase notes: 40 patches onto oven-sh/bun 36cd1514ec, one conflict. Upstream reworked how a
coverage report is put together the day before (oven-sh/bun#43158 counts every load of a file, so
`Report::generate` now folds the blocks of several SourceIDs and calls the converter itself), which
is the function the ignore comments of 2026-09-16 thread their argument through; that patch was
re-ported onto the new shape, and its tests and upstream's 13 new ones pass together. The WebKit
upgrade of the same day (oven-sh/bun#43882) made `CString::data()` a `char8_t` pointer, which broke
two lines of the `bun:sqlite` `db.function()` patch of 2026-08-31 at compile time; they use
`legacyCStringPointer()` now, as upstream's own calls to SQLite do. Nothing dropped, and the fork's
workflows were green after yesterday's push. This patch builds on the 2026-09-16 one in two places
(the `ignored_lines` argument of the converter and `ignore_hints::scan`); without that patch, drop
the argument and the three lines in `CoverageInclude.rs` that read the hints.

Files: `src/runtime/cli/test/CoverageInclude.rs` (new), `src/runtime/cli/test_command.rs`
(`finish_coverage_reports`, `has_test_file_name`),
`src/runtime/cli/test/parallel/{aggregate,runner}.rs`, `src/sourcemap_jsc/CodeCoverage.rs`
(`Report::never_executed`, `NeverExecutedPass`, the converter takes its source map as an argument),
`src/jsc/bindings/CodeCoverage.cpp` (`CodeCoverage__withFunctionsOfText`),
`src/jsc/bindings/ZigSourceProvider.{cpp,h}`,
`src/options_types/{code_coverage_options,context}.rs`, `src/runtime/cli/Arguments.rs`,
`src/bunfig/bunfig.rs`, `src/runtime/cli/mod.rs`, `completions/{bun-cli.json,bun.zsh}`,
`docs/test/code-coverage.mdx`, `docs/test/configuration.mdx`, `docs/runtime/bunfig.mdx`,
`docs/snippets/cli/test.mdx`, `docs/guides/test/migrate-from-jest.mdx`,
`test/cli/test/coverage.test.ts`.

### 2026-09-27: user-defined metadata for S3 objects

An S3 object carries the key-value pairs its uploader gives it, as `x-amz-meta-*` headers, and
Bun's S3 client could neither send nor read them. That is oven-sh/bun#17339 (21 upvotes,
"specifically the inability to add metadata to the object" keeps several people in the thread on
the AWS SDK), oven-sh/bun#16048 (23) and, for reading, oven-sh/bun#19301. A maintainer wrote it
once: oven-sh/bun#26154, for the Zig tree, which its author closed unmerged in June. This is its
API on the Rust tree, `metadata` on an upload and on what `stat()` returns:

```ts
import { s3 } from "bun";

await s3.write("invoice.pdf", pdf, {
  type: "application/pdf",
  metadata: { customer: "1042", "reviewed-by": "ana" },
});

const { metadata } = await s3.stat("invoice.pdf");
metadata; // { customer: "1042", "reviewed-by": "ana" }

// the default of every upload of a file, or of a client
const report = s3.file("report.csv", { metadata: { source: "nightly" } });
await report.write(rows); // source: "nightly"
await report.write(rows, { metadata: { source: "manual" } }); // replaced, not merged
await report.write(rows, { metadata: {} }); // none, and so is null

// a presigned upload signs them: the request has to send the same headers
const url = s3.presign("avatar.png", {
  method: "PUT",
  metadata: { user: "1042" },
});
await fetch(url, {
  method: "PUT",
  headers: { "x-amz-meta-user": "1042" },
  body,
});
```

`write()`, `writer()`, `S3Client.write()` and `Bun.write()` to an S3 file send it, whatever the
data is: a string or a buffer in one `PutObject`, a `Blob`, a local file, another S3 file, a
`Response` or a stream, and in a multipart upload with `CreateMultipartUpload` and not with the
parts. `fetch()` with `PUT` to an `s3://` URL sends the `metadata` of its `s3` option. `stat()`
returns the `x-amz-meta-*` headers of the response without the prefix and with lowercase keys,
`{}` for an object that has none, and builds the object when the property is read for the first
time.

Keys are header names, so they are case-insensitive and are sent in lowercase, and
`{ Color: "red", color: "blue" }` is an error and not a coin toss. A key has to be made of the
characters HTTP allows in a header name. A value has to be printable ASCII: a line break would be
a header of the attacker's choice in a signed request, and for other characters a client and a
server have to agree on the bytes of a header, which the S3 emulation of the tests and Bun do not
(a value in UTF-8 is a `SignatureDoesNotMatch`). botocore refuses such values too
(`validate_ascii_metadata`). A `Map` or a `Headers` is refused, because it has no properties and
would upload as nothing. All of this throws before a request is sent. What Bun does not check is
the size. Amazon S3 stops at 2 KB of keys and values, other services at other sizes, so the
`MetadataTooLarge` of the service is what the caller gets.

The signature is where the work is. Signature Version 4 signs the headers in the order of their
names, so the metadata sits between `x-amz-date` and `x-amz-request-payer`, sorted, and it signs a
value without the spaces around it and with one space for every run of spaces (`"  a   b "` is
signed as `a b` and sent as written). The list of signed headers and the canonical request are
each written by one function for requests with and without metadata, and a request without it
pays one `Option` check: the fixed buffers stay, and only a request with metadata moves the
canonical request to the heap, since 2 KB of metadata next to a session token do not fit in the
4 KB that were enough until now. `SignResult` still holds its 11 headers in an array, and the
metadata headers are added to the request in `execute_simple_s3_request`, the function that every
upload of the S3 client passes through. In a presigned URL they are signed headers
(`X-Amz-SignedHeaders=host;x-amz-meta-user`), as in #26154 and in botocore, and only for `PUT` and
`POST`: the download link of a file that has metadata does not ask its reader for headers. The AWS
SDK for JavaScript moves them into the query string instead, where the uploader does not have to
know them. That would be a second mode, and the emulation does not read metadata from a query
string, so it could not have been tested here.

Differences from #26154: no limit of 32 entries and no 2 KB check in the client, values that are
not ASCII and keys that repeat are refused, `stat()` does not hold a strong reference to an object
that nobody may read, and a presigned `GET` leaves the metadata out.

The tests run against the S3 server that upstream added the day before
(`test/packages/s3-server`, oven-sh/bun#44054). It verifies the signature of every request, so a
header that is signed in the wrong place, or a value that is signed as written, is a 403 there as
it would be at Amazon. One test talks to a raw socket, because the emulation answers with
lowercase header names and `stat()` has to read `X-Amz-Meta-Customer` too.

A review pass (three readers: the signing, the plumbing, and the docs, types and tests) found
what follows, and all of it is fixed in this commit. `fetch()` to an `s3://` URL sent the metadata
for a stream and dropped it for a string. The HTTP client sends the first 250 headers of a request
and drops the rest without a word, so 300 small keys, which fit in 2 KB, were signed and not all
sent: a 403 for valid input, or an upload that loses keys on a server that reads a missing header
as an empty one. `metadata` takes the 238 keys that fit next to the other headers of an upload.
(Upstream's HTTP client has sent every header since oven-sh/bun#46528, so the limit is now a
constant of the S3 client.) `metadata: null` kept the default where the rule
of the repo is that `undefined` keeps it and `null` turns it off. The JSDoc said "no control
characters" for what is "printable ASCII". One test read an object that the test before it had
made, the helpers picked the last request of an operation and not of a key, and the test for
percent-encoding compared the URL and never sent a request.

Not done. Values in other scripts are not written as RFC 2047 encoded words, which is what Amazon
S3 decodes, and the encoded words it returns are not decoded: `stat()` gives the header as it
came. `Bun.write()` has none of the S3 options in its types, `metadata` included, so the docs show
it with the metadata of the file. The retry of a failed upload sends the metadata again, by
reading, and no test makes an upload fail once.

Three older bugs turned up on the way and were reported, not fixed here. `writer()` without
arguments ignores the `storageClass`, `partSize`, `queueSize` and `retry` of its file, and
`writer()` never sends `x-amz-acl`. `contentDisposition` and `contentEncoding` given to `file()`,
which is the form the JSDoc shows, are dropped by a later `write()`. And `fetch()` to an `s3://`
URL with a body that is not a stream ignores `acl`, `storageClass` and `requestPayer`.

Rebase notes: 41 patches onto oven-sh/bun a4f1429148, nothing dropped, two conflicts, both from
oven-sh/bun#44086 ("Say the platform once"), which removes the `#[cfg]` attributes that repeat the
gate of the item around them and with that takes one level of indentation out of
`CopyFile::run_async`. The `append` patch of 2026-08-29 adds three conditions to that function
and a parameter to `write_bytes_to_file_fast`, and the watch-path patch of 2026-09-24 adds a field
to `ChangeEvent`. Both were put on the new shape without their own repeated attributes, and their
tests pass (the `--watch-path` tests need `--timeout 60000` on a debug build on this machine: each
restarts a debug bun three times). The fork's three workflows were green after yesterday's push.

Files: `src/s3_signing/metadata.rs` (new), `src/s3_signing/credentials.rs` (`sign_request`,
`SignedHeaders`, `CanonicalRequest`, `SignOptions`, `S3CredentialsWithOptions`),
`src/s3_signing/lib.rs`, `src/runtime/webcore/s3/credentials_jsc.rs` (`get_metadata`),
`src/runtime/webcore/s3/{simple_request,multipart,client}.rs`,
`src/runtime/webcore/{Blob,S3File,S3Client,S3Stat,fetch,Response}.rs`,
`src/runtime/webcore/blob/Store.rs`, `src/runtime/api/{BunObject.rs,S3Stat.classes.ts}`,
`src/jsc/webcore_types.rs` (the S3 blob store),
`packages/bun-types/s3.d.ts`, `docs/runtime/s3.mdx`, `test/js/bun/s3/s3-metadata.test.ts` (new),
`test/integration/bun-types/fixture/s3.ts`.

### 2026-09-29: `legalComments`, where the license comments of a bundle go

A comment that starts with `/*!` or `//!` is a legal comment: the license or the copyright notice
of a package, which a bundler has to keep. Bun kept them, minified or not, in the place where they
were in the code, and that was all it could do. oven-sh/bun#8727 asks for esbuild's
`--legal-comments` ("to have the licence exported to another file or to be removed completely"),
oven-sh/bun#9795 for the same from `Bun.build` (18 upvotes). A maintainer answered both: the
comments "are already extracted and emitted but we are missing a `--legal-comments` flag to control
what happens here", and "most of the work for this would be to just copy esbuild's implementation".
The linker had the two places marked (`// TODO: extracated legal comments`,
`// TODO: maybeAppendLegalComments`), the esbuild comparison page said "Not supported", and 13 tests
ported from esbuild were skipped with "legalComments not implemented in bun build". This is the
option, with esbuild's five values:

```sh
bun build ./src/index.ts --outdir ./dist --minify --legal-comments=linked
```

```ts
await Bun.build({
  entrypoints: ["./src/index.ts"],
  outdir: "./dist",
  minify: true,
  legalComments: "linked", // "none" | "inline" | "eof" | "linked" | "external"
});
```

```txt
dist/index.js            ends with /*! For license information please see index.js.LEGAL.txt */
dist/index.js.LEGAL.txt

/*! my-app (c) 2026 Acme, Inc. */

Bundled license information:

pkg-a/index.js:
pkg-b/lib/b.js:
  /*!
   * Copyright (c) Someone
   * Released under the MIT license
   */
```

`inline` is what Bun did and stays the default. `none` removes the comments. `eof` moves them to
the end of each output file, after the wrapper of the format and before the `footer`. `linked` and
`external` write them to `<output file>.LEGAL.txt`, one more output with `kind: "asset"` and the
hash of its content (in `outputs` too when there is no `outdir`), and `linked` ends the output
file with a comment that names it, before the `sourceMappingURL` comment and with the `publicPath`
when there is one. An output file that has no legal comments gets no file and no comment. In the
three modes that move them, a text that several files of the project repeat is there once per
output file, and the comments of a file under `node_modules` are listed under the path of that file
in its package (what follows the last `node_modules`), because a notice that does not name its
package would read as the license of the whole bundle. Files with the same comments share one
entry. With `eof` that list is one comment, in which `(*` and `*)` stand for `/*` and `*/`. All of
this is esbuild's behaviour, and for the same input the text is the same: compared with esbuild
0.21.5, the version in the repo's `node_modules`, the end of the file and the `.LEGAL.txt` file
differ only in the shared entries, which esbuild has had since evanw/esbuild#4139. CSS works the
same way for the comments that Bun's CSS parser keeps, the `/*!` comments at the start of a
stylesheet.

How it is built follows esbuild too. The printer is the one place that prints an `S::Comment`, and
the parser makes that statement for legal comments only, so `js_printer::Options::legal_comments`
decides there: print it, drop it, or keep the text and return it with the code
(`PrintResultSuccess::legal_comments`, in the order of the source and each text once). That way a
comment in a function that tree shaking removes goes with the function, and the source map is that
of the code that is really there. `post_process_js_chunk` collects what the part ranges of a chunk
returned, in the order of the code, and `legalComments.rs` writes the end of the file or the
`.LEGAL.txt` file. For CSS the linker reads `StyleSheet::license_comments` and tells the CSS printer
not to print them. The file is written where the source map of a chunk is written, on both paths
(to disk and in memory), and is counted in `OutputFileList` like it. `print_ast`, which prints a
whole file for `bun build --no-bundle` and for the runtime, appends what it took out, so
`--no-bundle` has `none`, `inline` and `eof`. The `[hash]` in the name of a chunk covers the
`.LEGAL.txt` file and the mode, because the file is named after the chunk and the comment of
`linked` is added after the content is hashed. A build that does not use the option allocates
nothing for it: it pays one `match` for each legal comment it prints, and a check for "no comments"
per printed file and per chunk.

One part is not behind the option, and it is the one change to the output of a build that does not
set it. A legal comment of several lines kept the indentation it had in the source and got the
indentation of the output on top, so a comment inside a function came out as

```js
function f() {
  /*!
   * twice as deep as it was
   */
}
```

and moved to the end of the file it would have kept four spaces of a function that is no longer
around it. The parser now takes the source indentation off the lines after the first
(`comment_text_without_indent`, esbuild's `CommentTextWithoutIndent`: the column of the `/*` in
code points, or less when a line starts before it), and allocates only for a comment that has
something to take off. In the 16 MB that `test/bundler/bytecode-portability/libraries.js` bundles,
real packages with more than 70 legal comments, this changes no byte. The version of the runtime
transpiler cache is not raised: an entry that an older build wrote differs in the spaces inside a
comment.

Differences from esbuild, all on purpose. The default is `inline` where esbuild bundles with
`eof`: a change of default is a separate decision. `</script` and `</style` in a comment are not
escaped, because Bun escapes them where it writes a chunk into an HTML file and nowhere else, not
in a string either. A `*/` in the `//!` comment of a package, in the path of a package or in the
public path is written as `* /` where it would end the comment that Bun puts around it. esbuild
prints it as it is and the output is a syntax error. A file whose parts are printed in several
ranges is listed once. `linked` and `external` are an error with `compile` (there is no file next
to a chunk that lives in an executable or in an HTML file), with `--no-bundle` and with `--app`,
and the CLI wants `--outdir` for them, as it does for an external source map.

A review pass (three readers: the printer, the parser and the list, then the output files, CSS and
the checks of the options, then docs, types and tests; every finding was checked by a second
reader) found what follows, and all of it is fixed in this commit. The comment of `linked` was
escaped in two halves, so a public path that ends with `*` in front of a name that starts with `/`
ended the comment early. Two files with the same path in their packages, such as two versions of
one package under different parents, were one entry with the comments of both: the entries are by
file now, as in esbuild. `bun build --app` ignored the flag in silence. The `.LEGAL.txt` output had
the hash `00000000`. `--no-bundle` kept the `\r` of a CSS comment that the bundler takes out. The
help text lost a word in angle brackets to the formatter of the help. The docs named React in their
example, whose license Bun does not keep, and did not say which comments are not legal comments.
The three tests of closing tags ran under esbuild's names with the opposite of esbuild's
expectation: they are `todo` with esbuild's expectation again, and the behaviour of Bun has its own
tests. Two assertions could not tell the feature from its absence. Comments of several lines in
`src/` are one line each now.

Not done. `@license` and `@preserve` do not make a legal comment in Bun yet, which is how React and
lodash mark theirs. That is an open upstream PR (oven-sh/bun#41013) and is left to it, so that this
commit and that PR do not touch the same lines: the option handles whatever the parser calls a legal
comment. The same PR keeps a legal comment that is written in front of an `import()` in the same
statement, which the parser drops today in every mode. Of the 13 ported tests 7 run. The other 6
stay `todo` with the expectations of current esbuild, and a comment above them names the three
reasons: `@license` and `@preserve`, CSS comments that are not at the start of a stylesheet, and
the closing tags. The metafile does not list the `.LEGAL.txt` files (it does not list source maps
either). `Bun.Transpiler` has no such option. U+2028, U+2029 and a `\r` without `\n` do not count
as the end of a line when the indentation is taken off.

One older bug turned up and was reported, not fixed here: `bun build src/in.js
--outfile=dist/out.js` writes into `src/` as soon as the build has a second output file, a linked
source map for example. It is the reason why the CLI wants `--outdir` for a `.LEGAL.txt` file.

Rebase notes: 42 patches onto oven-sh/bun 9f70da0741, no conflicts, nothing dropped. The fork's
three workflows were green after the last push, which was on 2026-09-27. One older soup mismatch
is still open: `test/bundler/bundler_bytecode_portable.test.ts` pins the hashes of whole bundles,
and three of them (`all.js`, `libraries.js`, `happy-dom`) contain the `__toESM` helper, in which
the `bytes` loader patch of 2026-09-10 adds a condition. That line is the only difference between
what the released bun and this build print for `libraries.js`, so the snapshot belongs to that
patch and not to this one. It is not updated yet: the test needs a quarter of an hour on a debug
build.

Files: `src/options_types/bundle_enums.rs` (`LegalComments`), `src/options_types/{lib,context}.rs`,
`src/js_printer/lib.rs` (`Options::legal_comments`, `PrintResultSuccess::legal_comments`,
`print_ast`), `src/js_parser/parse/mod.rs` (`comment_text_without_indent`),
`src/bundler/linker_context/legalComments.rs` (new),
`src/bundler/linker_context/{postProcessJSChunk,postProcessCSSChunk,generateCompileResultForCssChunk,generateChunksInParallel,writeOutputFilesToDisk,OutputFileListBuilder,generateCodeForFileInChunkJS}.rs`,
`src/bundler/{Chunk,LinkerContext,bundle_v2,options,transpiler,lib}.rs`,
`src/css/{printer,css_parser}.rs` (`PrinterOptions::license_comments`),
`src/runtime/cli/{Arguments,build_command}.rs`,
`src/runtime/api/{JSBundler,js_bundle_completion_task}.rs`, `packages/bun-types/bun.d.ts`,
`docs/bundler/{index,esbuild,minifier}.mdx`, `docs/snippets/cli/build.mdx`,
`completions/bun-cli.json`, `test/bundler/bundler_comments.test.ts`, `test/bundler/cli.test.ts`,
`test/bundler/bun-build-api.test.ts`, `test/bundler/esbuild/default.test.ts`,
`test/bundler/expectBundled.ts`, `test/integration/bun-types/fixture/build.ts`.

### 2026-10-01: Web Storage: `sessionStorage`, `localStorage` and `Storage`

Node.js has had the Web Storage API without a flag since version 25, Deno has it, and every
browser does. Bun's compatibility page said "🔴 Not implemented. Bun has no `Storage`,
`localStorage` or `sessionStorage` globals", oven-sh/bun#19115 asks for it and lists the ponyfills
people use meanwhile, and `bun --localstorage-file=x app.js` took Node's flag without a word and
then threw `ReferenceError: localStorage is not defined`. Now:

```ts
// always there, kept in memory, one per Worker
sessionStorage.setItem("theme", "dark");
sessionStorage.theme; // "dark"
Object.keys(sessionStorage); // ["theme"]
sessionStorage instanceof Storage; // true
```

```ts counter.ts
// there when --localstorage-file names the file to keep it in
const runs = Number(localStorage.getItem("runs") ?? 0) + 1;
localStorage.setItem("runs", String(runs));
console.log(`run ${runs}`);
```

```sh
$ bun --localstorage-file=./local-storage.db counter.ts
run 1
$ bun --localstorage-file=./local-storage.db counter.ts
run 2
$ node --localstorage-file=./local-storage.db counter.ts   # the same file
run 3
$ bun test --localstorage-file=:memory:                    # a localStorage that is not written anywhere
```

`Storage` is the interface of the HTML specification: `length`, `key()`, `getItem()`,
`setItem()`, `removeItem()`, `clear()`, and every item as a property, so `storage.theme`,
`storage.theme = "dark"`, `delete storage.theme`, `"theme" in storage`, `Object.keys()`,
`JSON.stringify()` and a spread all do what they do in a browser. Keys and values are strings and
are kept code unit for code unit: the empty string, a NUL and a lone surrogate come back as they
went in. A storage holds 10 MB of keys and values, two bytes a code unit, and the write that would
go past that throws a `DOMException` named `QuotaExceededError` (code 22) and changes nothing.
`new Storage()` throws, and so do `Object.freeze()`, `seal()` and `preventExtensions()` of a
storage.

The file is an SQLite database with the schema of Node.js, statement for statement: the two tables,
the three triggers that keep the quota, keys and values as blobs of UTF-16 code units, WAL. So
`--localstorage-file` means the same file to both runtimes. That was checked with Node.js 26.3.0 in
both directions, with an empty key and a lone surrogate among the items, and a test does it again
wherever a `node` of version 25 or later is installed. Several processes can have the file open
(SQLite's locking, a busy timeout of three seconds), and a process sees what another one wrote the
next time it looks: no lookup on a storage is ever answered from a cache, neither Bun's own nor the
inline caches of the JIT. A `Worker` opens the same file and has a `sessionStorage` of its own. The
file is made the first time `localStorage` is used, not when the process starts. A process that
exits closes the databases of its main thread, which leaves one file with no `-wal` and `-shm`
beside it. A `Worker` that is still running at that moment keeps its connection, and then the two
files stay until the next open takes them in, as after a kill. A file that cannot be opened, or
that has tables of these names with something else in them, is an `ERR_INVALID_STATE` error of the
operation that needed it, with Node's messages for a malformed file.

Where it differs from Node.js, on purpose:

- Without `--localstorage-file`, `localStorage` is not a property of the global object at all,
  which is what it was in Bun until today: `typeof localStorage` is `"undefined"`,
  `"localStorage" in globalThis` is `false`. Node 26 defines a getter that returns `undefined` and
  prints an `ExperimentalWarning` the first time anything reads it. Every program that only asks
  `typeof localStorage !== "undefined"` to find out where it runs would start to print that warning
  under Bun, and `"localStorage" in globalThis` would start to say yes to something that is not
  there.
- A relative path is resolved against the directory the process started in. Node resolves it when
  `localStorage` is first used, so a `process.chdir()` before that moves Node's file and not Bun's.
- The two globals are plain properties and can be assigned, `globalThis.localStorage = mock`,
  which is what test setups do. In Node they are accessors.
- It follows WebIDL where Node's interceptors do not. A symbol is an ordinary property with its
  attributes (the one subtest of the Web Platform Tests that Node lists as failing,
  `symbol-props.window.js` "defineProperty not configurable", passes). An item whose name a
  property of the prototype chain has, `"length"` or `"getItem"`, is not a property of the storage:
  it is not listed by `Object.getOwnPropertyNames()`, and `delete storage.getItem` leaves it, where
  Node lists it and removes it. `getItem()` and `removeItem()` reach it either way.
- `PRAGMA optimize` is not run when the file is opened. Node runs it, and the `ANALYZE` it can
  start does not wait for a connection that is writing, so the first use of a file while another
  process wrote to it failed at once with "database is locked", in Node 26.3 too. The switch of a
  new file to WAL has the same impatience, and that one is retried for the three seconds.

The class is native (`JSStorage`, a JavaScriptCore object with the hooks of a "legacy platform
object": get, set, define, delete and list own properties, and prevent extensions). The hooks start
from what WebKit's bindings generator writes for an interface with a named getter, setter and
deleter, with three changes. The generated setter leaves a name alone that the prototype chain has,
the specification and the Web Platform Tests give every string to the setter, and this does what
the specification says. The generated list of own properties has every item, this one leaves out
the hidden ones. And the visibility check looks at the prototype chain before it looks for the
item, because the first is a hash lookup and the second is a query, so `localStorage.getItem(...)`
never asks the database whether there is an item called "getItem". The storage itself is Node's
`node_webstorage.cc` on the SQLite that `bun:sqlite` and `node:sqlite` already use, the one library
of the process (the system's, loaded on demand, on macOS), with the statements prepared once per
storage and reset after every use: a statement that is left stepped keeps its read transaction, and
with it a snapshot in which the writes of other processes do not show. The database operations
return errors and never throw, so that a lookup the engine makes for itself (a `VMInquiry`) can
drop an error where a script's lookup throws it.

What it costs a program that does not use it: two entries in the static table of the global object,
which is generated at build time. Nothing is allocated at startup, SQLite is not opened (or, on
macOS, loaded) until the first operation on a storage, and `localStorage` is one more property of
the global object only in a process that was started with the flag.

Tests. `test/js/third_party/wpt-webstorage` runs the 21 Web Platform Tests files for the interface
that need no document (1238 subtests), in a child process that has the flag. Two subtests are
listed as expected failures: they ask for the new `QuotaExceededError` interface with `quota` and
`requested`, which Bun does not have. The fixture has its own `test()`, the synchronous one of
`testharness.js`, and takes the assertions from the shim that upstream's `wpt-streams` uses, which
got the one assertion those two subtests call. `test/js/web/storage/storage.test.ts` has what the
suite does not: the globals, the flag, the file and its schema read back with `bun:sqlite`, two
live processes, six processes that use a new file at the same moment, a Worker, the quota, files
that are malformed (the cases of Node's `test-webstorage.js`, and its check that a failed open does
not leak the connection), `bun test` with the flag, with and without `--parallel`, and a loop that
runs a lookup through the optimizing tiers of the JIT and then changes the item. Both files pass on
the debug build with address sanitizer, and with JavaScriptCore's exception check validation on.
The machine this was built on was very busy with other work (a load average in the hundreds on
sixteen cores), and there the tests of `storage.test.ts` that start processes needed
`--max-concurrency=3` to stay under the default timeout of five seconds. Earlier in the day, on the
same machine with less on it, the file passed as it is in six seconds.

A review pass (three readers: the C++, the behaviour against the specification and Node, then docs,
types and tests) found what follows, and all of it is fixed in this commit, the behaviours with
tests. A write that went over the quota from a script of a `node:vm` context made the exception
with the wrong kind of global object and wrote past the end of it. The visibility check asked the
prototype chain in a mode in which JavaScript must not run, and a lazy property of `Bun` or
`process` is made by JavaScript: `Object.setPrototypeOf(sessionStorage, Bun)` and one lookup
aborted the process. `Object.freeze(localStorage)` did not throw and turned every item into the
string `"undefined"`, on disk, because a descriptor that has no value was given to the setter.
The triggers call `OCTET_LENGTH()`, which SQLite has had since 3.43, and macOS 13 has 3.39, where
every write would have failed: a library that does not have the function is now given one, which
was tried against SQLite 3.38.5. An array with a storage in its prototype chain read its holes from
it with `array[1]` and not with `join()` or `slice()`. `bun test --parallel` did not pass the flag
to its workers. `--localstorage-file=` without a value was ignored where Node exits with an error.
The first use of a file failed when another process was writing to it (the `PRAGMA optimize`
above). The first version of the Web Platform Tests fixture ran the bodies of the tests after their
file had been evaluated, so the 1076 subtests that `storage_setitem.window.js` registers in a loop
over a `var` all tested the last string of the loop. And the docs said that both storages are
shared by everything in the process, which is not true of a `sessionStorage` and a Worker.

Not done. `--no-webstorage`, Node's switch to turn it off. The `QuotaExceededError` class.
`StorageEvent`, which is for other documents. A `bunfig.toml` key for the file. The flag is for the
whole process: the `execArgv` of a `Worker` cannot give it another file, as it can in Node. Under
`bun test --isolate` the connection of a finished test file stays open until its global object is
collected. Node's own `test/parallel/test-webstorage.js` is not in the tree because it pins things
that Bun does differently or does not have. Built and run on Linux x64 only: the macOS path (the
`lazy_sqlite3.h` include that `NodeSqlite.cpp` uses, and the function for old libraries) and
Windows were not compiled here, and on Windows the path is given to SQLite as it is, without the
`\\?\` prefix that Node adds for paths longer than 260 characters.

Two things are older than this commit and were reported, not fixed here. `toMatchSnapshot()` and
the diff of `toEqual()` list the properties of an object without asking the object, so they print a
storage as `Storage {}`. And a method that `spyOn()` replaced on an object that only inherited it
stays on the object as an own property after `mockRestore()`, which on a storage shows up in
`Object.keys()`: spy on `Storage.prototype`.

A design check was started before the code (where should it live, a native class or a TypeScript
builtin with a `Proxy` as in Deno) and was stopped after five hours without a verdict, so the
choice of the native class is this commit's own: it is where upstream has been moving (the streams
rewrite, `node:sqlite`), and `JSSharedEnvMap` is the precedent for such an object in the tree.

Rebase notes: 43 patches onto oven-sh/bun 4b02e1031d, which was upstream's main when the day's run
started, two textual conflicts, nothing dropped. Upstream appended tests to
`test/cli/hot/hot.test.ts` where the `.env` patch of 2026-08-23 appends its own, and
oven-sh/bun#43571 ("honor If-Range") added a field to `RequestContext` in the three places where
the compression patch of 2026-09-04 adds `encoding`. Both sides were kept, and the `--hot` `.env`
test, the compression tests and upstream's If-Range tests pass on the rebased build. The fork's
three workflows were green after the last push, which was on 2026-09-29.

Files: `src/jsc/bindings/sqlite/JSStorage.cpp`, `src/jsc/bindings/sqlite/JSStorage.h` (new),
`src/jsc/bindings/ZigGlobalObject.{cpp,h,lut.txt}`,
`src/jsc/bindings/webcore/{DOMIsoSubspaces,DOMClientIsoSubspaces}.h`,
`src/runtime/cli/{Arguments,mod}.rs` (`--localstorage-file`), `src/runtime/node/node_process.rs`,
`src/runtime/cli/test/parallel/runner.rs`, `src/jsc/VirtualMachine.rs` (the exit hook),
`scripts/build/unified.ts`, `docs/runtime/web-apis.mdx`, `docs/runtime/nodejs-compat.mdx`,
`docs/snippets/cli/run.mdx`, `test/js/web/storage/storage.test.ts` (new),
`test/js/third_party/wpt-webstorage/` (new), `test/js/third_party/wpt-testharness-shim.ts`,
`test/integration/bun-types/fixture/globals.ts`.

### 2026-10-02: npm trusted publishing (OIDC) for `bun publish`

With npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers) a CI job publishes
without a stored token. The job shows the registry an OIDC id token, the registry knows which
workflow of which repository may publish the package, and it answers with a publish token that
lives for minutes. Long-lived npm tokens have been going away since 2025, so this is how a release
workflow is meant to authenticate now. `bun publish` did not do it: on a job with
`id-token: write` and no token it sent nothing and stopped with `error: missing authentication`
(oven-sh/bun#22423), and the workflow needed `npm publish` for that one step. Now:

```yaml
permissions:
  contents: read
  id-token: write
steps:
  - uses: actions/checkout@v4
  - uses: oven-sh/setup-bun@v2
  - run: bun install --frozen-lockfile
  - run: bun publish
```

```sh
bun publish
# Tag: latest
# Access: default
# Registry: https://registry.npmjs.org/
# Auth: trusted publishing (OIDC)
#
#  + my-package@1.0.0
```

The steps are those of the npm CLI (`lib/utils/oidc.js` and `lib/commands/publish.js`, read on its
`latest` branch while this was written):

1. The id token is `NPM_ID_TOKEN` when that is set, which is how GitLab CI (`id_tokens:`) and
   CircleCI hand it over. Otherwise, on GitHub Actions, it is requested: a GET of
   `$ACTIONS_ID_TOKEN_REQUEST_URL` with `audience=npm:<hostname of the registry>` added and
   `$ACTIONS_ID_TOKEN_REQUEST_TOKEN` as the bearer. A job has those two variables only with the
   `id-token: write` permission.
2. The exchange is `POST /-/npm/v1/oidc/token/exchange/package/<name>` at the host of the registry
   that the package goes to (the registry of its scope for a scoped package), with the id token as
   the bearer and the name escaped as in the publish URL (`@scope%2fname`). Like npm, it asks at
   the root of the host even when the registry URL has a path.
3. The token in the answer is used for the upload, for the version lookup of
   `--tolerate-republish` before it, and for an OTP retry.

The exchange comes before configured credentials and replaces them when it succeeds, which is npm's
order. The reason is the placeholder: `actions/setup-node` writes `_authToken=${NODE_AUTH_TOKEN}`
and sets the variable to `XXXXX-XXXXX-XXXXX-XXXXX` when there is no secret, so "a token is
configured" says little in CI. When the registry refuses the exchange, the configured credentials
are used and nothing is printed. When there are none, or the registry then rejects them, the error
carries the registry's reason. npm shows that only with `--verbose`, and it is the first thing one
needs when a trusted publisher is set up wrong:

```
error: missing authentication (run `bunx npm login`)
note: trusted publishing (OIDC) failed: registry.npmjs.org answered the token exchange for "my-package" with HTTP 404: OIDC token exchange error - package not found
```

`--dry-run` does the exchange and stops before the upload, as in npm, so a dry run in the release
workflow tells whether the trusted publisher is right. `bun publish <tarball>` takes the same path.

Where it differs from npm:

- npm runs this only when `ci-info` says GitHub Actions, GitLab or CircleCI. Here `NPM_ID_TOKEN`
  is enough wherever it is set, so a CI that npm's registry starts to accept needs no new release
  of Bun. The request for a token is made on GitHub Actions only, as in npm.
- npm prints nothing about a failed exchange below `--verbose`. Bun prints the one `note:` above
  when the publish fails, and with `--verbose` also when it goes on with the configured token.
- The `Auth:` line of the summary is new.
- npm turns provenance on after a successful exchange from a public repository. Bun has no
  `--provenance` (oven-sh/bun#30522 is open upstream for it), so a package that is published this
  way has no attestation. The docs say so.

What a publish that does not use it pays: two environment lookups, no allocation and no request.
Requests are made only when an id token is on offer: one (the exchange) with `NPM_ID_TOKEN`, two
on a GitHub Actions job with `id-token: write`. A job that has the permission for another reason
and publishes with an ordinary token makes those two requests, gets a 404 from the exchange and
goes on with its token, which is what it does with npm.

The code is `src/runtime/cli/trusted_publishing.rs` (the two requests, and the sentence for each
way they can fail) and about forty lines in `publish()`. The registry scope of the package is
cloned with the exchanged token in it, so the upload, the lookup and the OTP flow read the token
where they read a configured one, and nothing below `publish()` changed. The flow and the test plan
follow oven-sh/bun#29374 by David Gilman, which did this for the Zig tree and was closed as stale
when the tree became Rust. That PR tried the exchange only when no credentials were configured.
This one tries it first, for the placeholder reason above.

Tests are in `test/cli/install/bun-publish.test.ts`, next to the other tests that use a mock
registry. One `Bun.serve` is GitHub's token endpoint and the registry, it records every request,
and each test asserts the whole list: method, path and credential. They cover GitHub Actions end
to end, `NPM_ID_TOKEN` with and without GitHub Actions around it, a scoped package with a scope
registry, a registry URL with a path, a configured placeholder token, the three ways to fail with
their exact stderr, a job without the permission (no request at all), `--dry-run`, a tarball and
`--tolerate-republish`. With the released binary 13 of the 14 fail. The one that passes is the job
without the permission, which must behave as before.

Not done, and not checked. Provenance, as said above. It was not run against registry.npmjs.org,
which needs a real package and a real CI identity: the requests are the ones the npm CLI makes,
and the registry's answers are mocked. The two requests do not go through a proxy, like the upload
itself. Built and tested on Linux x64 only. A design check was started twice before the code was
written and both runs were cut off when the machine restarted, so the choices above are this
commit's own, made against npm's source. No separate review pass read the diff either, for the
same reason: the machine this was built on lost the work twice and spent hours unable to write to
its disk, and the commit landed about twenty hours after the day's run began.

Rebase notes: 44 patches onto oven-sh/bun 519963edc8, two textual conflicts, nothing dropped.
oven-sh/bun#41985 appended a unit test at the end of `src/bun_core/string/immutable.rs`, where the
"did you mean" patch of 2026-08-28 appends its own, and both were kept. oven-sh/bun#44352 shortened
the error conversion on the line of `src/jsc/VirtualMachine.rs` where the `bun serve` patch of
2026-09-19 renames the call it makes, and the renamed call got upstream's `?`. The rebased stack
builds, and the fork's three workflows were green after the last push.

Files: `src/runtime/cli/trusted_publishing.rs` (new), `src/runtime/cli/publish_command.rs`,
`src/runtime/cli/mod.rs`, `src/bun_core/env_var.rs`, `docs/pm/cli/publish.mdx`,
`test/cli/install/bun-publish.test.ts`.

### 2026-10-06: `Bun.Queue`, a message queue on SQLite

"Run this job now or in ten minutes, run it again with a delay when it fails, and do not lose it
when the process restarts" takes a queue library and a Redis or a Postgres today. oven-sh/bun#10931
asks for the queue to be built in ("a simple task queue like Deno queues, which might work on top
of sqlite"). With 96 upvotes it was the most wanted open request that nobody had a pull request
for: the one attempt, oven-sh/bun#22678 for the Zig tree, kept its jobs in memory, had no retries
and was closed unfinished. Now:

```ts
const emails = new Bun.Queue<{ to: string }>("emails", {
  path: "./queue.sqlite",
});

emails.consume(
  async batch => {
    for (const message of batch.messages) {
      await sendWelcomeEmail(message.body.to);
      message.ack();
    }
  },
  {
    maxRetries: 5,
    retryDelay: attempts => 2 ** attempts,
    deadLetterQueue: "emails-failed",
  },
);

await emails.send({ to: "ada@example.com" });
await emails.send({ to: "grace@example.com" }, { delaySeconds: 600 });
```

The API is that of Cloudflare Queues, which is where upstream's newer APIs come from (`Bun.cron`,
and the `Bun.DurableObject` of oven-sh/bun#42984): `send(body, { delaySeconds, contentType })`,
`sendBatch()`, `metrics()`, and a handler that gets a `MessageBatch` whose messages have `id`,
`timestamp`, `body`, `attempts`, `ack()` and `retry({ delaySeconds })`, with `ackAll()` and
`retryAll()` on the batch. A handler that returns acknowledges what it did not retry, and one that
throws retries what it did not acknowledge. The consumer settings of a `wrangler.toml` are the
options of `consume()`: `maxBatchSize`, `maxBatchTimeout`, `maxRetries`, `retryDelay`,
`maxConcurrency`, `deadLetterQueue`. The four content types are Cloudflare's too, JSON by default,
`"v8"` for what only the structured clone algorithm can copy. The names and the rules were taken
from Cloudflare's documentation and from workerd's `queue.c++` as they were on the day.

Without a `path` the queue is in memory, shared by name inside the thread, and gone with the
process. With one it is a SQLite file that any number of processes send to and consume from. A
consumer keeps the process alive until `stop()`, which waits for the batches in flight, or
`unref()`. `bun --hot` stops the consumers of the modules it is about to evaluate again, as it
stops the jobs of `Bun.cron`: without that, the consumer of the previous version of the code kept
taking the messages. Inside a `Bun.ModuleGraph` a queue is the graph's, as upstream's rule for
everything a graph opens says: a graph has a connection of its own to a file, its queues in memory
are not the host's, the timers and the handler of its consumers run in its context, and a consumer
whose graph was disposed ends without a word.

How it works. A message is one row of one table, `bun_queue(seq, queue, id, content_type, sent_at,
visible_at, attempts, lease, bytes, body)`, and the row is deleted when the message is
acknowledged. `visible_at` is when it may next be delivered: the end of its delay, of its retry
delay, or of the lease of the consumer that has it. A consumer takes the messages with
`visible_at <= now` in one `UPDATE ... RETURNING`, which sets a lease of `visibilityTimeout`
seconds (30), counts the attempt and writes a random token, and every later write carries
`AND lease = <token>`. So two consumers never get the same row, a message whose process was killed
is simply there again when the lease has run out, and a consumer that lost its lease cannot
acknowledge a message that somebody else has by then. A consumer that is alive extends its leases
every third of the timeout, however long the handler takes. A message that was delivered
`maxRetries + 1` times goes to the dead-letter queue (the row changes its queue and keeps its id
and its timestamp) or is deleted, also when every one of those deliveries ended with the death of
a process. `ack()` and `retry()` are written before they return, so a process that dies in the
middle of a batch has kept what it acknowledged. SQLite cannot tell another process that a row
arrived, so a consumer of a file reads the index every 100 milliseconds. In one thread, `send()`
wakes the consumers of the queue. A write that SQLite refuses, because another program held the
file for longer than the busy timeout of five seconds, is kept and written again later, with a
growing pause between the tries, and reported once.

The file is in WAL mode with `synchronous = NORMAL`: what `send()` resolved for survives the death
of the process, and after a power failure the file is intact and can miss the last moments. The
docs say that.

Where it differs from Cloudflare, all of it listed in the docs. `maxBatchTimeout` is 0, not 5
seconds, since five seconds before a lone job runs is not what one expects of a local queue, and
`maxConcurrency` is 1. `ack()` and `retry()` take effect when they are called, where workerd
collects them until the handler has returned. `send()` resolves to nothing, not to the metrics.
The size of a message, of a batch and of a delay have no limit of their own, and durations can be
fractions of a second. `retryDelay` can be a function of the attempts, `visibilityTimeout` and
`onError` are new for a handler, and a handler error without `onError` is printed with
`console.error()` and does not end the process.

It is a TypeScript builtin on `bun:sqlite` (`src/js/internal/queue.ts`, 1,100 lines), loaded the
first time `Bun.Queue` is read, the way `Bun.SQL` and this fork's `Bun.JWT` are. Two pieces are
C++: the lazy property, and six lines in `GlobalObject::reload()` that call the module's
`stopConsumers` if the module was ever loaded.

What it costs. A program that does not use it: one more entry in the static table of the `Bun`
object, the module in the binary (about 30 KB of source before minification in the debug build),
and on a `--hot` reload one read of an internal field. A program that does, measured with the
module's own source run as a user module on the released bun 1.4.3 on this machine (twelve
cores, a virtual disk): `send()` to a file is as fast as a single-row `INSERT` was at the time,
25,000 to 47,000 a second over the day with the bare `INSERT` at 30,000 to 50,000, and about
200,000 a second in memory. `sendBatch()` of 100 wrote 150,000 to 370,000 messages a second to a
file. A consumer with a handler that does nothing took 30,000 to 47,000 messages a second from a
file in batches of 10 and 60,000 to 100,000 in batches of 100. `ack()` for each message in a loop
makes each one a write of its own, about 15,000 a second from a file. `ackAll()` and the end of
the handler are one write for the batch. A consumer of a file that has nothing to do wakes ten
times a second, which was 5 to 7 milliseconds of processor time per second, most of it the waking
itself. These are numbers of the JavaScript and the SQL, not of a release build of this commit,
which was not made.

Tests are `test/js/bun/queue/queue.test.ts`, 50 of them, all of which fail on the released
binary: order and batches, the content types, delays, retries and their delays, dead letters, who
wins between `ack()`, `retry()`, `ackAll()` and `retryAll()`, `maxConcurrency`,
`maxBatchTimeout`, `stop()` and `close()` from outside and from inside a handler, validation, a
file read back with `bun:sqlite`, rows that another program wrote, a lease that is extended, six
processes that open one new file at the same moment (450 messages, none lost, none twice), a
consumer process that is killed twice with SIGKILL and the message that then becomes a dead
letter, a `Worker`, a `Bun.ModuleGraph` that is disposed, `bun --hot`, a database that refuses a
write (a trigger stands in for it), and what keeps the process alive. Eleven of them are for
what the reviews below found. Ten of those, and the `--hot` test, were run against the code with
the fix taken out, and failed. The eleventh, that `ack()` is written before it returns, is for a
fault that two readers measured. The types have a fixture,
`test/integration/bun-types/fixture/queue.ts`.

A design check was started before the code (where it should live: a TypeScript builtin, a native
class on sqlite3 as in oven-sh/bun#42984, a layer on `Bun.redis`, or only a recipe in the docs, and
which of Cloudflare's, Deno's and BullMQ's shapes). It was stopped after two hours and twenty
minutes with 32 of about 150 of its agents done and no verdict, so the choices are this commit's
own. The builtin was written as a user module first, and the multi-process and the crash
behaviour were tried with the released binary before anything went into the tree.

A review pass (four readers: the delivery logic, the SQL and several processes, the C++ and the
tests, the docs and the types; the first of them returned nothing) found what follows, and all of
it is fixed in this commit, the behaviours with tests. A handler without an `await` that called
`stop()` on its own consumer did not end the round of deliveries: the handler ran for every
message that was waiting, the consumer released its database twice, and the next `send()` on the
same file said "Database has closed". The same from `onError`. A consumer whose handler held up
the thread for longer than a lease took its own message a second time when a `send()` woke it
before its timer did. The lease of a claim was measured from before the wait for the write lock,
so with a lease shorter than that wait two processes could get one message. `ack()` was written
in the microtask after the call, where the docs said at once: it is written before it returns
now. `metrics()` read the body of every message to add up their sizes, 60 to 70 milliseconds for
a thousand messages of 256 KB by the reader's measurement: the table has the size in a column of
its own and the body as its last column now. A `maxBatchSize` of 2^63 or more passed the
validation and then failed in SQL for ever, in a loop without a pause: it has to be a safe
integer, and a consumer whose database does not answer waits between its tries, longer each time.
A transaction that SQLite had already rolled back (a full disk) reported the failed `ROLLBACK` and
not the error. `Bun.Queue` was missing from upstream's test that wants every property of `Bun`
classified for `Bun.ModuleGraph`, which asked the question that the per-graph stores above answer.
In the tests: a test that depended on 200 milliseconds not passing between two lines, two
timeouts that were shorter than the ones CI gives, queue names that a second run in the same
process got again, handlers that waited for ever when an assertion failed before them, and child
processes that nobody ended when a test timed out. In the docs: a `Map` sent as JSON is not
refused but arrives as `{}`, a batch is in the order of sending and not of becoming deliverable,
a handler that blocks for most of a lease is enough for a second delivery, and so is a second
consumer in the same process, and a queue in the application's own database needs a warning.

A second pass, two readers over the code as it was after those fixes, found more, fixed here as
well. The pause that lets the event loop run during a long backlog never happened: its ten
milliseconds were counted anew by every round of deliveries, and the next round starts from a
microtask, before any timer. 20,000 waiting messages and a handler without an `await` kept a
`setInterval` from ticking for two seconds. `close()` did not wait for a consumer that was already
stopping, and a second `close()` resolved before the first. A handler ran in the
`AsyncLocalStorage` context of whoever had sent the message, and so did every later delivery
from the timers armed there. A consumer that was stopping did not try a failed write again until
its last batch ended, by which time the lease of an acknowledged message could be over. In
memory, a batch that waited to fill did not notice the messages whose delay ended meanwhile.
`onError` could stop the consumer from a place where a timer was armed right after. The consumer
trusted `batch.messages` and `message.attempts`, which a handler can assign to. And four things
had no test that failed without them: the check of the lease in every write, the transaction of
`sendBatch()`, the whole path of a write that fails, and that pause. The readers ran the module
through 2,000 rounds with injected `SQLITE_BUSY` and a matrix of 192 re-entrant calls, and found
no lost wakeup, no store released twice and no handler called after `stop()` had resolved.

Not done, and not checked.

- A `send()` cannot be part of a transaction of the application, on any connection. On the
  application's own database file it is worse than that: called while the application's
  connection in the same thread has a write transaction open, it waits five seconds for a lock
  that cannot be released and fails. The docs say so. Taking a `bun:sqlite` `Database` instead of
  a path is the follow-up.
- A claim and a retry change the size of the row (`lease` is NULL or a number), and SQLite then
  writes the row again, body included. For a body beyond a page that is the whole body in the
  WAL for every delivery: 8.5 MB for a message of 8 MB by the reader's measurement. The docs say
  to send a reference instead.
- Other processes are only found by the poll every 100 milliseconds, and an idle consumer of a
  file pays for it. Watching the WAL file would do both better.
- The retry of `SQLITE_BUSY` around the switch of a new file to WAL is tested only by chance.
  Without it, one to three of ten processes that made the file together failed with the released
  binary, but the test with its six processes still passed once when the retry was taken out.
- No priorities, no way to list, remove or purge messages, no repeating jobs (`Bun.cron` can
  send), no Redis or Postgres behind it, no exactly-once.
- `"v8"` bodies are JavaScriptCore's serialization, whose format belongs to the version of Bun
  that wrote it.
- Built and run on Linux x64 only. macOS has the system's SQLite (3.39 on macOS 13), and the SQL
  uses nothing newer than `RETURNING` (3.35), but it was not run there, and neither on Windows.
- Under heavy load on this machine (36 busy loops on 12 cores) the two tests that start several
  processes ran into the default timeout of five seconds of a local `bun test`. CI passes its own,
  longer one.

One thing is older than this commit and was found on the way, not fixed here. Under `bun --hot`,
when the entry module throws, the timers that it had armed never fire, while a server that it had
started keeps answering. The released bun 1.4.3 does the same. The fixture of the `--hot` test
ran into it: its watchdog timer did not end a process whose module had failed, so the fixture
catches the error and exits by itself.

Rebase notes: 45 patches onto oven-sh/bun 13a98b0dbd, nothing dropped, one conflict.
oven-sh/bun#44473 took version 34 of the runtime transpiler cache for a change of its own, which
is the number the `import.meta.glob()` patch of 2026-09-12 had taken, so that patch bumps it to 35
now. The rebased stack builds and the `import.meta.glob()` tests pass. Three older patches were
amended in place: the ones that add `Bun.INI` (2026-08-19), `Bun.CSV` (2026-08-25) and `Bun.JWT`
(2026-09-14) now name their property in upstream's "every property of Bun is classified" test of
`test/js/bun/module-graph/module-graph-isolation.test.ts`. Upstream added that test with
`Bun.ModuleGraph` on 2026-09-17 (oven-sh/bun#42590), and it has failed on this stack since, which
nobody saw because the fork's three workflows do not run it. They were green after the last push,
which was on 2026-10-03.

Files: `src/js/internal/queue.ts` (new), `src/jsc/bindings/BunObject.cpp` (the property),
`src/jsc/bindings/ZigGlobalObject.cpp` (`GlobalObject::reload()`), `packages/bun-types/bun.d.ts`,
`docs/runtime/queue.mdx` (new), `docs/docs.json`, `docs/runtime/bun-apis.mdx`,
`test/js/bun/queue/queue.test.ts` (new), `test/js/bun/module-graph/module-graph-isolation.test.ts`,
`test/integration/bun-types/fixture/queue.ts` (new).

### 2026-10-07: `Bun.msgpack`, MessagePack built in

JSON is text. Bytes go through base64, a `Date` comes back as a string, an integer above 2^53
comes back wrong, and the message is larger than it has to be. [MessagePack](https://msgpack.org)
is what programs use where that matters (Redis values, WebSocket frames, msgpack-rpc, Fluentd,
Neovim), most languages read it, and in JavaScript it has meant a dependency: msgpackr or
@msgpack/msgpack. oven-sh/bun#12075 asks for a native one ("msgpackr is faster than JSON in Node,
but slower in Bun"). It has 19 upvotes, no reply from a maintainer and no pull request. Upstream
has the text formats (`Bun.TOML`, `Bun.YAML`, `Bun.JSON5`, `Bun.JSONL`, `Bun.XML`) and no binary
one. Now:

```ts
const bytes = Bun.msgpack.encode({
  id: 1,
  tags: ["a", "b"],
  at: new Date("2026-10-07T08:00:00Z"),
});
// Uint8Array(24). The same value is 57 bytes of JSON.

Bun.msgpack.decode(bytes);
// { id: 1, tags: ["a", "b"], at: 2026-10-07T08:00:00.000Z }

// A stream: the values that are complete, and where the first incomplete one starts.
const { values, read, error } = Bun.msgpack.decodeChunk(pending);
pending = pending.subarray(read);
```

`encode(value)` returns a `Uint8Array`. Where MessagePack has no type of its own it does what
`JSON.stringify()` does, so there is one set of rules to remember: a property that is `undefined`,
a function or a symbol is left out, those values are nil in an array, `toJSON()` is called, boxed
primitives are unwrapped, keys come in `Object.keys` order and a cycle throws a `TypeError`. What
JSON cannot hold is written in its MessagePack type: a typed array, a `DataView` and an
`ArrayBuffer` as bin, a `Date` as the timestamp extension (in the smallest of its three formats,
and nil when the date is invalid, as JSON's `null`), a `BigInt` as a 64-bit integer (a
`RangeError` beyond 64 bits), a `Map` as a map with keys of any type, a `Set` as an array, `NaN`
and the infinities as floats. Safe integers take the smallest integer format, every other number
is a float 64, and a lone surrogate in a string becomes U+FFFD as for `TextEncoder`.

`decode(bytes)` reads exactly one value from any typed array, `DataView` or `ArrayBuffer`. A map
is an object (number keys become strings, any other key type is an error), bin is a `Uint8Array`
that shares no memory with the input, a timestamp is a `Date`, a 64-bit integer is a number while
it is a safe integer and a `BigInt` beyond, bytes that are not UTF-8 become U+FFFD as for
`TextDecoder`. Input that is not MessagePack, that ends inside the value or that goes on after it
is a `SyntaxError` that says which.

`decodeChunk(bytes, start?, end?)` is `Bun.JSONL.parseChunk` for MessagePack, with the same
result, `{ values, read, done, error }`, and the same clamping of the offsets. A value that has
not arrived completely is not an error, so a socket handler keeps `bytes.subarray(read)` and calls
again. `Bun.msgpack.Extension` is a type from -128 to 127 with its bytes: `decode()` returns one
for every extension that is not the timestamp and `encode()` writes it back as it was, so what Bun
has no type for survives a round trip (the handles of the Neovim API, for one).

The decoder is for input that nobody vouches for. Every length is checked against the bytes that
are left before anything is allocated for it, so `dd ff ff ff ff` is a `SyntaxError` and not an
array of four billion elements. Nesting ends with a `RangeError` where the stack does. A key named
`__proto__` is an ordinary property, as for `JSON.parse`. The bits of a NaN in the input do not
reach a JSValue as they are.

Where it differs from the two libraries, checked against msgpackr 2.1.0 and @msgpack/msgpack 3.1.3:

- `undefined` is nil, and left out as a property. msgpackr writes an extension of its own for it
  (`d4 00 00`), @msgpack/msgpack keeps the key with nil.
- A `BigInt` is always 64 bits. @msgpack/msgpack throws without `useBigInt64`, and without it
  reads a 64-bit integer into a number that has lost digits. msgpackr does what Bun does.
- `Map`, `Set` and `ArrayBuffer` are written as what they hold, as msgpackr does.
  @msgpack/msgpack writes `{}` for all three.
- `toJSON()` is called, so a `URL` is its string. @msgpack/msgpack does not call it.
- A lone surrogate is U+FFFD. Both libraries write `ed a0 80`, which is not UTF-8.
- An unknown extension is an `Extension`. msgpackr throws, @msgpack/msgpack has `ExtData`.
- `__proto__` stays a key. msgpackr renames it to `__proto_`, @msgpack/msgpack throws.
- The byte `0xc1` is an error. msgpackr returns an object for it.
- bin is copied out of the input. Both libraries return a view of the input.

It is C++, `src/jsc/bindings/BunMessagePack.cpp`, next to `Bun.JSONL`. The encoder takes the
property names and offsets of an object from its structure, as `JSON.stringify` does, and falls
back to `get` when a getter changes the object under it. It finds `toJSON` through the cache that
JavaScriptCore keeps on the structure for `JSON.stringify`. An array whose storage is int32 or
double is written in one loop. The first kilobyte is written on the stack, and a larger result
becomes the `ArrayBuffer` of the `Uint8Array` without a copy. The decoder makes an object the way
`JSON.parse` does: when the structure already has a transition for the next key, the key is
compared with the name of that transition and the value is stored at its offset, with no lookup of
the name. Arrays are made once, at their final length, with int32 or double storage when their
elements allow it. Short strings that repeat inside one input are one string.

Numbers, from a release build of this commit without LTO (`--profile=release --lto=off`), on the
machine this was written on, a shared virtual machine where one measurement moves by tens of
percent: the smallest time of two runs of `bench/msgpack/msgpack.mjs` (mitata).

|                                        | `Bun.msgpack` | msgpackr | @msgpack/msgpack | JSON and TextEncoder/TextDecoder |
| -------------------------------------- | ------------- | -------- | ---------------- | -------------------------------- |
| encode one object, 159 bytes           | 0.83 µs       | 0.81 µs  | 7.1 µs           | 0.88 µs                          |
| decode it                              | 0.78 µs       | 1.8 µs   | 2.3 µs           | 0.45 µs                          |
| encode 1,000 objects, 157 KB           | 0.41 ms       | 1.23 ms  | 2.93 ms          | 0.50 ms                          |
| decode them                            | 0.81 ms       | 2.79 ms  | 3.82 ms          | 1.03 ms                          |
| encode 10,000 numbers                  | 68 µs         | 235 µs   | 463 µs           | 372 µs                           |
| decode them                            | 95 µs         | 88 µs    | 147 µs           | 330 µs                           |
| encode 1,000 ASCII strings of 64 bytes | 27 µs         | 42 µs    | 367 µs           | 40 µs                            |
| decode them                            | 43 µs         | 82 µs    | 1.53 ms          | 75 µs                            |
| encode 1,000 Latin-1 strings           | 33 µs         | 77 µs    | 155 µs           | 69 µs                            |
| decode them                            | 98 µs         | 176 µs   | 395 µs           | 58 µs                            |
| encode 1,000 strings with CJK          | 34 µs         | 62 µs    | 164 µs           | 37 µs                            |
| decode them                            | 104 µs        | 192 µs   | 441 µs           | 62 µs                            |
| encode 64 KB of binary                 | 22 µs         | 8 µs     | 19 µs            | 24 µs (base64)                   |
| decode it                              | 22 µs         | 1.3 µs   | 0.7 µs           | 31 µs (base64)                   |

So: objects and strings are 1.5 to 3.5 times as fast as with msgpackr in both directions, except
that one small object is encoded at the same speed. Arrays of numbers are encoded 3.5 times as fast
and decoded at the same speed. Large binary is slower: decoding copies the bytes where the
libraries hand out a view of the input, and msgpackr encodes into a buffer that it keeps between
calls. `JSON.parse` is still ahead on strings that are not ASCII, and on one small object.

What a program that does not use it pays: one entry in the static table of the `Bun` object, one
lazy class structure in the global object (16 bytes, and one more `initLater` when a global object
is made), and 41 KB of code in the 84.9 MB release binary (the sum of the sizes of the 50 symbols
in `Bun::MessagePack`, from `nm`).

Tests are `test/js/bun/msgpack/msgpack.test.ts`, 229 of them. All fail on the released binary,
which has no `Bun.msgpack`. They have the msgpack-test-suite of Yusuke Kawasaki (MIT, 85 values in
233 encodings: every encoding must decode to the value, and `encode()` must write one of them),
the exact bytes @msgpack/msgpack writes for a mixed value, input written by msgpackr, the
boundaries of every format, the `JSON.stringify` rules one by one, getters that change the object,
proxies, cycles, every prefix of a message (each is a `SyntaxError`), lengths that promise more
than there is, 100,000 levels of nesting in both directions, a stream cut at every size, random
structured values there and back, random bytes, and every error message. The debug build ran them
with `BUN_JSC_validateExceptionChecks=1`. One test, objects of 65,535 and 65,536 properties, is
skipped in debug builds, where making such an object takes seconds. It passes on the release
build. The types have a fixture, `test/integration/bun-types/fixture/msgpack.ts`, and the docs
page is `docs/runtime/msgpack.mdx`, whose examples were run.

Not done, and not checked.

- There are no options. No way to get a `Map` back from `decode()`, to get every 64-bit integer
  as a `BigInt`, to write float 32, or to give an extension type a class.
- `decodeChunk()` starts at the first byte of an incomplete value again on every call. A value of
  many megabytes that arrives in small chunks is read that many times. A decoder that keeps its
  place would fix it and needs an object with state.
- A typed array that is not a `Uint8Array` is written as its bytes and comes back as a
  `Uint8Array`. A timestamp loses what is finer than a millisecond.
- `decode()` has no way to return bin as a view of the input, which is what makes the libraries
  faster on large binary.
- The decoder of an array of numbers fills a temporary list before it makes the array. Reading
  straight into the array would need the length to be trusted, or a second pass.
- The numbers are from one noisy machine and a build without LTO. A release build as CI ships it
  (ThinLTO, PGO) was not made, and neither was a comparison on Node.js.
- Built and run on Linux x64 only. The code has no platform-specific part, and it assumes, as the
  rest of the bindings do, that typed arrays are little-endian.
- A design check (C++ beside `Bun.JSONL`, Rust beside `Bun.TOML`, a TypeScript builtin, or only
  a recipe in the docs) was started before the code. It had returned nothing after four and a
  half hours and 113 of its agents, so it was stopped and the choices are this commit's own. No
  separate review pass read the diff.

Rebase notes: 46 patches onto oven-sh/bun bbdc5a519e, nothing dropped. Upstream's `bun check`
(oven-sh/bun#44361) met five patches. Four are textual. It added `watcher_for_threads` where the
`.env` patch of 2026-08-23 adds its function to `src/jsc/VirtualMachine.rs`, and both were kept.
It added `check` to the chain of comparisons in `which()` that the "did you mean" patch of
2026-08-28 had turned into the `ROOT_COMMANDS` table: `check` is a row of the table now, with
upstream's rule that a package.json script named `check` wins as a guard, and `bun chek` gets "did
you mean "bun check"?". It put the type check of the entry point in front of `load_entry_point` in
`run_command.rs`, where the `--watch-path` patch of 2026-09-24 starts its watcher, which now
starts before the check. It declared a module on the line where the trusted publishing patch of
2026-10-02 declares its own. The fifth did not conflict and did not compile: the parser struct `P`
got a third const generic, `SEMA`, and the `impl` block of the `import.meta.glob()` patch of
2026-09-12 had two. That patch was amended. The rebased stack builds, and the tests of the patches
that were touched by hand pass (`run_command.test.ts`, `watch.test.ts`, the two `import.meta.glob`
files). The fork's three workflows were green after the last push.

Files: `src/jsc/bindings/BunMessagePack.cpp` (new), `src/jsc/bindings/BunMessagePack.h` (new),
`src/jsc/bindings/BunObject.cpp` (the property), `src/jsc/bindings/ZigGlobalObject.h` and
`src/jsc/bindings/ZigGlobalObject.cpp` (the class structure of `Extension`),
`packages/bun-types/bun.d.ts`, `docs/runtime/msgpack.mdx` (new), `docs/docs.json`,
`docs/runtime/bun-apis.mdx`, `bench/msgpack/` (new), `test/js/bun/msgpack/msgpack.test.ts` (new),
`test/js/bun/msgpack/msgpack-test-suite.json` (new),
`test/js/bun/module-graph/module-graph-isolation.test.ts`,
`test/integration/bun-types/fixture/msgpack.ts` (new).

### 2026-10-09: `Bun.build({ watch: true })`, watch mode for the bundler API

`bun build --watch` builds again when a file changes. `Bun.build()` had nothing like it, so a build
that needs the JavaScript API (for plugins, most of all) could not watch. oven-sh/bun#5866 asks for
it: open since September 2023, and with 136 upvotes the open feature request for the bundler that
has the most. A search of the repository finds no pull request for it. The workarounds in its thread
watch a source directory with `fs.watch` and call `Bun.build()` for every event. They know nothing
of what the bundle imports, so a change outside that directory is missed and a change to a file that
is in no bundle builds again. Now:

```ts
const watcher = Bun.build({
  entrypoints: ["./src/index.tsx"],
  outdir: "./dist",
  plugins: [myPlugin],
  watch: true,
});

for await (const result of watcher) {
  if (result.success) console.log(`Built ${result.outputs.length} files`);
  else for (const message of result.logs) console.error(message);
}
```

With `watch: true`, `Bun.build()` returns a `BuildWatcher` in place of a promise. It is an async
iterator of `BuildOutput`: the first build, then a build for every change. That is the shape the
maintainer of the bundler preferred in the thread ("i like the async iterator proposal the most"),
over a callback and over the context object of esbuild that later comments ask for. Leaving the loop
stops the watcher. `watcher.stop()` does the same from outside, and so does `await using` at the end
of a block. The process stays alive until then.

What it does, point by point:

- What is watched is every file on disk that the last build read: entry points, imports, assets,
  files that the `onLoad` of a plugin handles. Files in `node_modules` are left out, as in the dev
  server. The list is taken again from every build, so a file is watched from the build that first
  imports it and no longer than the bundle imports it. A watcher whose build read no such file has
  nothing to wait for, and ends after that build.
- A rebuild is a complete `Bun.build()` of the same options, which is what `bun build --watch` is
  too (it restarts the process). The options are read once, when the watcher is made, its own and
  the ones it inherits, and arrays and plain objects in them are copied. Every build gets a copy of
  that, so what the `setup()` of a plugin does to `build.config` is gone with its build.
- A build that fails is a result with `success: false` and its `logs`. `throw` has no say: a
  rejection would end a `for await` loop and leave the watcher running behind it. What makes
  `Bun.build()` throw or reject on a rebuild is such a result too, with the error in `logs`: the
  `setup()` or `onEnd` of a plugin that throws, the directory of the entry point that is gone. The
  next change tries again.
- After a failed build the watcher also waits for what was missing. For a relative import that did
  not resolve, and for an entry point that is not there, it watches the nearest directory that
  exists for the one name that would be the missing thing (`value`, `value.ts`, or the `index` of a
  directory of that name) or the next step on the way to it. So "write the import, then create the
  file" builds without a second save, and nothing else that appears in that directory does.
- Changes that come together are one build: the watcher waits until no watched file has changed for
  50 milliseconds. A change during a build starts the next one as soon as that one has ended.
- `next()` returns the newest build that it has not returned yet. Builds that finished while the
  body of the loop was busy are skipped, so a slow consumer does not fall behind. Each build is
  returned once.
- The watcher builds whether or not anything reads the results. `Bun.build()` rejects on failure so
  that an error cannot go unseen, and a watcher has no promise to reject, so as long as nothing has
  called `next()` it prints the errors of a failed build to stderr, like the command line.
- `stop()` returns a promise. A build cannot be cancelled: one that is running writes its files, its
  result is dropped, the promise resolves when it has ended, and only then does a loop that was
  waiting end.
- One error ends the watcher: a directory that cannot be watched (the inotify limit). The `next()`
  that is waiting rejects with it, once. When none is waiting it is printed, and kept for the next
  one.

What makes it hold up, and what the review below made of the first version:

- It watches directories and not files, one `fs.watch` for each directory that has an input, and an
  event counts when it names an input. That survives an editor that saves by renaming a new file
  over the old one, a file that is deleted and made again, and a checkout.
- A watched directory can itself be removed, moved, or replaced by another at the same path, and the
  watcher of the old one hears nothing after that. Linux reports it as an event named after the
  directory. On that event, and after every build, the directory is compared with the one that is
  watched, by inode and by time of birth: ext4 gives a directory that is made right after another
  was removed the same inode number.
- A file can change between the moment a build reads it and the moment it is watched (the first
  build, and the build that first imports it). And what a failing build missed can appear while that
  build is still running. Both are looked for when a build has ended: a file that was not watched
  during the build and has a modification or change time after its start, or is gone, and a missing
  name that is there after all. Either starts another build at once. That build does not look again,
  so one that fails the same way twice is not made a third time.
- A build waits for an async `setup()` before it starts. The watcher says that it is building before
  it calls `Bun.build()`, so an event or a timer that comes in meanwhile waits for the build, and
  `stop()` waits for it too.
- A build of a watcher looks once more for an import that did not resolve, past the directory cache
  of the resolver, the way `bun build --watch` does. Without it the first build of a script that had
  just written a file failed two times in three in the debug build, with "Could not resolve" for a
  file that was there (see "not done" for the rest of that cache).

How it is made. The maintainer's outline in the thread was a native class that installs a
`bun_watcher::Watcher` on `BundleV2.bun_watcher`, the way the dev server does, with the warning that
"there are a bunch of event loop / lifetime issues". This commit does less in native code.
`Bun.build()` looks at `watch` before it reads anything else, and with `true` hands the config to
`src/js/internal/build_watcher.ts` (about 570 lines). That module calls the same native build for
every rebuild through an internal function, which differs from `Bun.build()` in three things: a
failed build resolves, an unresolved import is looked for once more, and the bundle thread copies
the paths of `graph.input_files` into the completion task, for a failed build too, which pushes them
into an array of the module before the promise settles. Files that were given in `files`, and files
that a plugin made up under a path of its own, are not among them. The module watches with the
internals of `node:fs` (not the public module, which a program may have patched). What that buys: a
rebuild goes through `JSBundleCompletionTask` like any build, so what upstream has built around it
holds without a line of new code: the ticket that makes VM teardown wait, the abort handles, and a
`Bun.ModuleGraph` whose `dispose()` closes the watchers of a build its code started, because the
context follows the code (there is a test for the last). What it costs is under "not done".

What a program that does not use it pays. Every `Bun.build()` call: one lookup of the property
`watch` on the config object. Every build: 32 bytes more in its completion task (an empty
`Option<Strong>` and an empty `Vec`), one `bool` in `BundleV2`, and three untaken branches. The
process: one internal module that is not loaded until a watcher is made (12.8 KB of JavaScript as
the debug build bundles it, without comments and not minified), one host function, one function in
C++. What that is in a release binary was not measured: no release build was made.

The types are four overloads. `watch: true` gives a `BuildWatcher`, `watch: false` a promise, a
`watch` of type `boolean` gives `Promise<BuildOutput> | BuildWatcher` so that a build script with
`watch: isDev` does not read `result.success` from a watcher, and everything else is a
`Promise<BuildOutput>` as before: a config typed as `BuildConfig`, `ReturnType<typeof Bun.build>`,
`Parameters<typeof Bun.build>`. The overloads have two prices. A type error in a config now reads
"No overload matches this call" with the error under each, at the same place as before. And a
function that is assigned to `typeof Bun.build` has to satisfy every overload, so a typed mock such
as `spyOn(Bun, "build").mockImplementation(async () => fake)` no longer compiles without a cast. A
reviewer counted 8 such errors in a file of the patterns, against none before.

Tests are `test/bundler/bun-build-watch.test.ts`, 36 of them, none of which runs on the released
binary (the file fails at its import of the testing hook, and `Bun.build()` there returns a promise
whatever `watch` is). No test waits for time to pass. `bun:internal-for-testing` tells what a
watcher watches, which names it waits for, how many builds it has started, and calls back after
every file system event it is told of, so a test can say "by the time the watcher heard of the last
of these changes, no build was pending". One test measures time, in the direction a slow machine
cannot break: a rebuild starts at least 45 ms after the last change. They cover: a change to the
entry point and to an import in another directory, a save by rename, a syntax error and its fix, a
first build that fails, a deleted and restored import, a directory that another is renamed over, a
directory removed and made again, an import that does not resolve until its file is created (next to
the importer, as the index of a directory, and two directories down one level at a time), a file
created while the failing build runs, what does not count after a failed build (other files, a new
directory, the temporary file of `compile`), a missing entry point, a removed and restored entry
directory, the watch list after an import is added and removed, a write during the first build, a
write to a new import during the rebuild that first reads it, a write during a build that is held in
`onLoad`, a hundred writes at once, the 50 ms, own output next to the input, `node_modules`, nothing
to watch, the newest result, each result once, `break`, `stop()` during a build, `await using`,
plugins (virtual modules, `onLoad` of a file, `setup()` per build, an async `setup()` with a save
inside it, `setup()` and `onEnd` that throw), the copy of the options (nested, inherited, changed by
a plugin), invalid options, the printing of a failure nobody asked for and its end once somebody
has, a child process that stays alive for exactly two builds, and one whose `Bun.ModuleGraph` is
disposed. After the last change to the module the debug build ran the file three times, one of them
with `BUN_JSC_validateExceptionChecks=1`. Before it, five times, two of those with twelve busy loops
beside it: one of the two lost the test with the two-build child process to the 5 second default of
a local run (the runner of CI gives a test 90). `tsc` on `src/js` and oxlint are clean, `tsc` on
`test/` has nothing to say about the new file, and `test/internal/source-lints/` and the types test
pass. Also run: `metafile.test.ts` and `bundler_plugin.test.ts` (131 pass), and
`bun-build-api.test.ts`, where ten concurrent tests and a test of 400 builds hit their timeouts in
the debug build. Run alone, the ten take between 3.3 and 5.1 seconds each against the limit of 5.
They were not compared with a build without this commit.

A review pass (four readers with the debug build, each with an area: the state machine of the
module, the native side, real file systems and tools, and the docs, types and tests, about 360
probes in an hour) found no crash, assertion or sanitizer report in the first version, and found it
wrong in these ways, all of which are fixed above and have a test: a save during an async `setup()`
started a second build inside the first (29 deep in one probe, a stack overflow at 172) and let
`stop()` resolve early. After a failed build every new file in a watched directory started a build,
which never ended with a `compile` that fails (it writes a temporary file next to the entry point)
or a plugin that clears its output directory. A file created while the failing build ran was never
seen. A directory removed and made again kept a dead watcher, because only the inode number was
compared. A directory replaced by rename was not noticed until something else built. An `onEnd` that
threw once, or a removed entry directory, ended the watcher for good. Inherited options were
dropped, nested ones were not copied, and what a plugin did to the options piled up from build to
build. A loop ended before the build that `stop()` waited for. An output spelled through a symlink
to the source directory built for ever. The check for a change before the watch missed a deleted
file and a file renamed into place. The testing hook could be reached from user code. Three tests
could pass with their subject broken, and two child-process tests sat on the local timeout. The
readers also confirmed what held: no lost update in 21 rounds of random writes, `process.exit()` and
`worker.terminate()` in every state, a `Bun.ModuleGraph` disposed with builds waiting, no growth of
objects or file descriptors over 300 rebuilds, and that the `Strong` in the completion task cannot
be dropped on the bundle thread.

Not done, and not checked.

- A rebuild runs in the process of the build before it, and the resolver keeps what it has read
  there. A changed `tsconfig.json` or `package.json` is not read again, a package that is installed
  after a build failed for the lack of it stays unresolved, and `.env` values that are inlined stay
  what they were. Two plain `Bun.build()` calls in one process show the same, on the released binary
  too, so it is not this commit's, and it was handed to an upstream session with two reproductions.
  Until it is fixed, those changes need the process started again, and the docs say so.
- None of these start a build either: a change to a `tsconfig.json` or a `package.json`, a file that
  a plugin reads on its own (esbuild has `watchFiles` and `watchDirs` for that, oven-sh/bun#4689), a
  macro, a new file that an import would now resolve to in place of the file it found, a symlink
  that is pointed at another file (the input is the file it pointed to), a write through another
  hard link. There is no `rebuild()` to ask for a build by hand.
- When a second watcher of the same directory is open (another `BuildWatcher`, or the program's own
  `fs.watch`) and the directory is replaced, the watcher that is made for the new one hears the old
  one: `fs.watch` reuses the watcher it has for the path. That is so for plain `fs.watch` on the
  released binary, and not in Node.js 26. It was reported to the hand-off of this session and not
  taken up.
- A file that was written or renamed in the 10 ms before a build started, and was not watched yet,
  counts as changed during it: a script that writes a file and then makes a watcher builds twice at
  the start. The other way round, a change in the first few milliseconds of a build could be missed
  without those 10 ms, because the kernel stamps files with a clock that lags by up to a tick.
- `await watcher.stop()` inside a plugin callback of the watcher's own build never resolves: the
  build waits for the callback. The docs and types say to call it without `await` there.
- There are no options: not the delay, not `node_modules`, no `AbortSignal`.
- Nothing is incremental. Every rebuild parses every file, as the command line does. The request for
  esbuild's `context()` in the thread is mostly a request for that.
- With `check: true`, a file that only the type checker reads (a type-only import) is not an input
  of the bundle and is not watched.
- Under `bun --hot`, a watcher that a reloaded module made goes on, like a timer or an `fs.watch`
  does. Stop it in the module, or keep it on `globalThis`.
- No test makes `fs.watch` fail, so the one way a watcher ends by itself is covered by reading only.
- Built and run on Linux x64 only. On macOS and Windows the names in events are compared without
  regard to case (and on macOS to how an accent is composed), and the event named after a removed
  directory is assumed to look as it does on Linux, where a directory that is replaced is also found
  after the next build. Nobody ran either. Where `fs.watch` hears nothing (some network and
  container mounts), neither does this.
- A design check was started before the code (the shape of the API: async iterator, callback or
  context object; and the layer: a native watcher on `BundleV2`, this module, or a recipe in the
  docs). It was stopped after three and a half hours with 34 of its agents done and no verdict, so
  the choices are this commit's own.

Rebase notes: 47 patches onto oven-sh/bun e655c58032, nothing dropped, four conflicts. All four are
with oven-sh/bun#44614, which fixed every type error in `test/` and touched 824 files. Two are in
fixtures of the types, where upstream and a patch both add lines at the end (`Bun.semver.parse()` of
2026-08-15 in `fixture/bun.ts`, `lines()` of 2026-08-18 in `fixture/streams.ts`): both are kept. One
is a type annotation upstream added on a line that the `#semver:` patch of 2026-09-17 had moved into
a helper of `bun-install-git-deps.test.ts`, and one is the import line of `bundler_comments.test.ts`
that the `legalComments` patch of 2026-09-29 also changes. The rebased stack builds. The tests of
the two patches with a test that was merged by hand pass (`bundler_comments.test.ts`,
`bun-install-git-deps.test.ts`), and so do `test/internal/source-lints/` and the types test. The
types test needed one change more: it names the line of `fixture/streams.ts` where `lines()` is an
error under `lib.dom`, and the lines upstream added above moved that from 92 to 109, so the
`lines()` patch is amended. Upstream's commit brought `test/` to no type errors, and says that
nothing in CI checks it. On this stack `tsc -p test` reported 43: the 2 that upstream names as known
for TypeScript 6, 5 in four files that no patch of this stack touches (`cli/check/check.test.ts`,
`bun-server.test.ts`, `webkit-upgrade-dbdca7545d.test.ts`, `s3-stream-stored-error-fixture.ts`), and
36 in the tests of ten patches. Those ten patches are amended so that the 36 are gone, which the
type checker of `bun check` confirms for the ten files: SOCKS5 (`proxy.test.ts`, 11), Web Storage
(6), zip (`archive.test.ts`, 5), `EventSource` (3), response compression (3), `expect.poll()` (2),
`Bun.JWT` (2), `legalComments` (2), Web Locks (1) and S3 metadata (1). The changes are of the kind
upstream made: `expect<unknown>(...)`, a cast, a `!`, a `@ts-expect-error` that had nothing to
expect. The transpiled output of eight of the files is the same byte for byte before and after.
`expect-poll.test.ts` differs by line breaks, and `eventsource.test.ts` now passes `url.href` to
`Response.redirect()`, whose type takes no `URL`: those two files were run again and pass. The other
eight were not run again.

Files: `src/js/internal/build_watcher.ts` (new), `src/jsc/bindings/BundlerWatch.cpp` (new),
`src/runtime/api/JSBundler.rs`, `src/runtime/api/js_bundle_completion_task.rs`,
`src/bundler/bundle_v2.rs`, `src/js/internal-for-testing.ts`, `packages/bun-types/bun.d.ts`,
`docs/bundler/index.mdx`, `docs/bundler/esbuild.mdx`, `test/bundler/bun-build-watch.test.ts` (new),
`test/integration/bun-types/fixture/build.ts`.

### 2026-10-13: `testMatch`, custom test file patterns for `bun test`

`bun test` runs the files whose name ends in `.test`, `_test`, `.spec` or `_spec` before the
extension, and nothing could change that. A project that names its tests `*.unit.ts` and
`*.int.ts`, or keeps them in `tests/` without a suffix, had to rename them or hand `bun test` a
list from `find`. oven-sh/bun#3440 asks for patterns: open since June 2023, 40 thumbs up, "Jest and
Vitest both allow us to specify a custom glob", and a maintainer's answer in the thread that "we
can do this now" that bun has globs. oven-sh/bun#26714 did it in Zig as `[test] include` in
February 2026. The sweep after the Rust rewrite closed it as stale, and nobody had reviewed it.
This is that feature on the Rust tree, under Jest's name:

```toml
# bunfig.toml
[test]
testMatch = ["**/*.unit.ts", "**/*.int.ts"]
```

```sh
# for one run: the flag replaces the list in bunfig.toml
bun test --test-match '**/*.unit.ts'
bun test --test-match 'tests/**' --test-match '!tests/fixtures/**'
```

The name is Jest's because its neighbours are: `pathIgnorePatterns` is `testPathIgnorePatterns`,
the flags of `bun test` are Jest's in kebab case, and the rule for `!` below is Jest's. The
`include` of a Vitest config works as a `testMatch` too.

What it does:

- A pattern is a `Bun.Glob` pattern, matched against the path of a file relative to the project
  root (the directory `bun test` runs in), like `pathIgnorePatterns`. `tests/**` is the `tests`
  directory of the project. A `./` in front is dropped.
- A pattern with a `!` in front takes files away, by the rule of Jest's `globsToMatcher`: the
  patterns are asked in order and the last one that has a say decides, a pattern on the paths it
  matches and a negated one on the paths it rejects.
  `["tests/**", "!tests/helpers/**", "tests/helpers/e2e.ts"]` means what it says. A `!(a|b)` group
  in front counts as a negation, as in Jest.
- A list of only negated patterns takes files away from the default names. This is not Jest's
  rule, where such a list makes every file a test. A file without tests fails a Jest run. In bun it
  runs and passes, so `testMatch = ["!e2e/**"]` would have executed every script in the project.
- A group with alternatives needs no prefix: `**/*.(spec|test).ts` is read as
  `**/*.@(spec|test).ts`. Jest's matcher (picomatch) reads a bare group that way and `Bun.Glob`
  reads it as text, and Jest lists are full of them: old versions of Jest had
  `**/?(*.)(spec|test).js?(x)` for a default. Parentheses without a `|` stay text, so
  `app/(marketing)/**` is the directory it looks like.
- `<rootDir>` in front of a pattern is the directory in `[test] root`, or the project root
  without one, with or without the slash behind it.
- Nothing else about discovery changes. A test file still needs an extension that bun loads as
  JavaScript or TypeScript (`tests/**` does not run `tests/data.json`, and a `[loader]` mapping
  counts), `node_modules` and dot directories are not scanned, `pathIgnorePatterns` and the
  positional filters still apply, and a file path on the command line runs whether or not a
  pattern matches it.
- `--test-match` replaces `testMatch` for the scan. A wrong `testMatch` in bunfig.toml is an error
  with or without the flag.
- `coverageSkipTestFiles` leaves out the files the patterns name in place of the files with a
  default name. A run with `--test-match` also leaves out the tests it did not ask for: what
  `testMatch` in bunfig.toml names, or without one the default names. So
  `bun test --coverage --test-match '**/*.unit.ts'` does not report `cart.int.ts` as source.
- When nothing matches, the message names the patterns in place of the four suffixes, and adds a
  note when a pattern ends in an extension that bun does not run (`features/**/*.feature`
  without a loader).

The cucumber case from the issue thread works and is in the docs and the tests: `testMatch =
["features/**/*.feature"]`, `[loader] ".feature" = "ts"`, and a preload plugin whose `onLoad`
turns a feature file into `test()` calls.

How it is made. `Scanner.rs` has two new types. `TestMatch` is one list: the patterns prepared
once with upstream's `bun_glob::Prepared`, and the project root as it was when the run started.
`TestFiles` is the two lists, the flag's and bunfig's. The scanner asks `TestFiles::scanned()` at
the one place where it took a file name for a test. `coverageSkipTestFiles` asks
`TestFiles::names()` through the runner, where upstream asked for the suffix, so a `--parallel`
worker answers the same (it gets `--test-match` on its command line when coverage is on, and
reads bunfig.toml itself). A pattern is rewritten once, when the list is made: the prefix goes,
a bare group gets its `@`, and what stood behind a dropped prefix is escaped where it would
otherwise join the `!` in front (`!./(old)/**` is not the group `!(old)/**`). The other places
this could have lived were weighed and left: globs as positional arguments (what `node --test`
has) would change what `bun test [id]` means today and give plain `bun test` no configuration,
and more than one `root` does nothing for suffixes.

What a project that does not use it pays. A scan: an `Option` that is `None`, asked twice for a
file. A module load under `--coverage`: the same `Option` on the runner. `TestOptions` is 48
bytes larger (two empty `Vec`s), the runner and the scanner 8 each, and `bun test` has one more
flag in its table. No release build was made, so there is no number for the binary.

Against Jest. A reviewer wrote Jest's `globsToMatcher` over the picomatch 2.3.1 and 4.0.4 that are
in `test/node_modules`, and compared real `bun test` runs with it on a tree of 77 files. Of 63
pattern lists of the kind Jest configs have, 60 now run the same files (48 before bare groups were
read Jest's way). The three that differ: `**.test.ts` and `**.spec.js`, which picomatch matches at
any depth and `Bun.Glob` only in the root, and a group without a `|`, `(*.)`. Of 200 random lists
of one to five patterns, 177 run the same files, and the 23 that differ are the lists of only
negated patterns, on purpose. The docs name what else differs: patterns are relative (Jest matches
absolute paths), `[id]` is a character class, and there is no `testRegex`.

A review pass before the push: four readers with the debug build, one each for the matcher
against picomatch, the scanner, the other `bun test` features, and the docs and tests, about 470
probes in an hour. No crash and no sanitizer report. What they found is fixed above and has a
test: a dropped `./` or `<rootDir>/` changed what the rest of a pattern meant. A `!(a|b)` group in
front added files where Jest removes them. A bare group matched nothing and said nothing. A list
of only negated patterns ran every file. `<rootDir>` ignored `root`. With `--coverage
--rerun-each` the header of the second run named a file that does not exist, because the first
version asked `resolve_path::relative()`, which answers in a buffer of the thread that
`TestCommand::run` is still reading the file name from: `TestMatch` now computes the relative
path itself. Coverage read the patterns against the directory a test had changed to. A run
narrowed with `--test-match` reported the other tests as uncovered source. An invalid bunfig
value passed with the flag and killed every `--parallel` worker without it. The hint blamed the
patterns when the extension was the reason. Two tests passed without the feature. There was no
second review after the rework. The first reviewer's harness was run again, with the numbers
above.

A bug in an older patch, found by the same readers: since `--last-failed` (2026-09-05), a test
file behind a symlink was printed under a garbled name, `linked.test.tsntation.ts:` for
`shared/implementation.ts:`, in every run. `LastFailed::begin_file` asked `relative()` after
`TestCommand::run` had taken the file name from the same buffer. It is fixed in that patch, by
asking first, with a test in `test-last-failed.test.ts`.

Tests: 31 in `describe("testMatch")` at the end of `test/cli/test/bun-test.test.ts`. All 31 fail
on the released bun (1.4.3) and pass on the debug build. The whole file in the debug build: 141
pass, 8 fail, none of the 8 in the new block. Six import `node:test` and take 5 to 7 seconds
against the local limit of 5 (they pass with `--timeout 60000`). Two make a value 100,000 levels
deep, which takes the debug build 14 seconds. They were not compared with a build without this
commit. Also run in the debug build, with `--timeout 60000` where a test does several runs:
`test-last-failed.test.ts` (8), `coverage.test.ts` (50), `test-shard.test.ts` (29),
`test-changed.test.ts` (20), `path-ignore-patterns.test.ts` (10), `concurrent-test-glob.test.ts`
(6) and `pass-with-no-tests.test.ts` (5) pass. `parallel.test.ts`: 44 pass, 3 fail. Two of the
three count worker processes by how long a file takes and fail alone as well: a file takes the
debug build longer than the 250 ms the test allows. They pass on the released bun, and were not
compared with a debug build without this stack. `test/internal/source-lints/`: 178 pass with the
released bun, which is how CI runs it. In the debug build it takes 22 minutes and three of its
tests hit the limit of 5 seconds.

Not done, and not checked:

- `coverageSkipTestFiles` asks about the path a module was loaded under. A test file behind a
  symlink is loaded under its real path, which the patterns may not name, and then it is in the
  report. The default names do not have this problem, because a suffix goes with the file.
- For a file path on the command line that bun cannot run, the note still says what `testMatch`
  needs, and a file path needs no match. Upstream's note for the default names has the same flaw.
- A `--parallel` worker reads `./bunfig.toml` and is not told of `--config`, on the released bun
  too. With `--config`, `--parallel` and `--coverage` together, a worker takes `testMatch` from the
  wrong file. Handed to an upstream session with a reproduction, and not taken up.
- `bun test --coverage` panics on the released bun when a test imports a `data:` URL of more than
  4096 bytes ("range end index 5042 out of range for slice of length 4096" when the table is
  made). `TestMatch` returns early for what is not a path, so this commit adds no second place.
  Handed to an upstream session as well, and not taken up.
- A scan still walks the whole tree. It does not start at `tests/` because the only pattern is
  `tests/**`.
- Built and run on Linux x64 only. On Windows the relative path is compared without regard to
  case and with both separators, and nobody ran it. The zsh completion was not tried in zsh.
- The design check that the harness asks for was not run. It traces a bug to its root cause, and a
  feature has none. The choices above are this commit's own.

Rebase notes: 48 patches onto oven-sh/bun c69a636b9d (37 commits since e655c58032, among them
`bun lint`, `bun fmt`, a new glob matcher and the merge of the open TLS fixes), nothing dropped.
Nine patches had conflicts. In seven, both sides are kept: three import lines
(`bunshell.test.ts`, `proxy.test.ts`, `pack_command.rs`), the module list in `cli/mod.rs`, a
section of `docs/runtime/bunfig.mdx`, the `Loader` type in three docs pages (upstream's formatter
had put it on one line, and with `"bytes"` it no longer fits), and `glob.rs` of the `ignore`
patch. Two took more. `is_ignored` in `test_command.rs` now gets prepared patterns from upstream,
so `collectCoverageFrom` prepares its list once. And upstream added `lint` and `fmt` to the chain
of compares that the "did you mean" patch had turned into the `ROOT_COMMANDS` table: they are two
rows of it now, and the check for a script of the same name is upstream's
`script_or_command::is_of_the_project`. Three patches built no longer and were changed without a
conflict. Upstream's `bun lint` brought a `strings::edit_distance` of its own (plain Levenshtein),
so the one of "did you mean" is `typo_distance`. The parser type lost a const parameter
(`import.meta.glob`). Upstream's new migration of Yarn Berry lockfiles builds a `LoadResultOk`,
which needed the `merged_conflict` field of the lockfile merge. After that the stack builds. The
tests of the patches that were touched pass in the debug build: `scan.test.ts` (215, and 6 that
compare with fast-glob time out, because fast-glob takes the debug build 142 seconds where
`Bun.Glob` takes 2.5 for the same 10,793 paths), `run_command.test.ts` and the `bun pm` test of
"did you mean", upstream's `test/cli/lint/help.test.ts` (56, it goes through the rewritten
`which()`), the SOCKS5 tests (44, five of them only when run alone), the `collectCoverageFrom`
tests (15, three only alone), both `import.meta.glob` files, the 70 lockfile merge tests, the
shell's `[[ ]]` tests, the source lints and the types test.

Files: `src/runtime/cli/test/Scanner.rs` (`TestFiles`, `TestMatch`),
`src/runtime/cli/test_command.rs`, `src/runtime/test_runner/jest.rs`,
`src/runtime/cli/test/parallel/runner.rs`,
`src/runtime/cli/Arguments.rs`, `src/bunfig/bunfig.rs`, `src/options_types/context.rs`,
`completions/bun.zsh`, `completions/bun-cli.json`, `docs/test/configuration.mdx`,
`docs/test/discovery.mdx`, `docs/test/code-coverage.mdx`, `docs/runtime/bunfig.mdx`,
`docs/guides/test/migrate-from-jest.mdx`, `docs/snippets/cli/test.mdx`,
`test/cli/test/bun-test.test.ts`.

### 2026-10-14: `bun test --coverage-reporter=html`, a coverage report to browse

`bun test --coverage` prints a table and can write `lcov.info`. The table says which lines of a file
did not run, and nothing shows them: for that one needs `genhtml` from the lcov package, an editor
extension or a coverage service. oven-sh/bun#4099 asks for the `html` reporter that Jest, Vitest, c8
and nyc have. It has been open since August 2023 and has 31 upvotes, and the last comment in it
says that `genhtml` on Bun's `lcov.info` is "not as good as" the Istanbul report. One attempt
exists, oven-sh/bun#21015 of July 2025 from the `jarred-sumner-bot` account. It was closed with CI
red and without a review. By its description it wrote one page per file under a flat name
(`src-utils.ts.html`) with the percentages and the uncovered line ranges, and not the source. A
search found no open pull request for an html reporter (oven-sh/bun#40218 adds a cobertura one).
Now:

```sh
bun test --coverage-reporter=text --coverage-reporter=html
```

```toml
[test]
coverageReporter = ["text", "html"]   # then: bun test --coverage
```

```txt
coverage/
├── index.html
└── src/
    ├── math.ts.html
    └── utils/
        └── string.ts.html
```

What it writes, point by point:

- `index.html` lists every file with the `% Funcs` and `% Lines` of the text table, the number of
  functions and lines that ran, and a bar. The "All files" row is the one of the table, made by the
  same function (`average_fraction`, which the table now calls too), so the two cannot differ. A
  number is red when it is below the threshold, by the rule the table colours with. The rows can be
  sorted by name and by either percentage, and filtered by a search box. That is the one script of
  the report, 1.2 KB, in the index alone. Without it the table is the files in the order of their
  names.
- The page of a file shows its source, one row for each line. A line that ran has a green mark, a
  line that is executable and did not run has a red mark and a red background, and a line the report
  does not count has none. The ranges of the "Uncovered Line #s" column are at the top, each a link
  to its first line, and every line has an anchor (`#L12`).
- The pages mirror the directories of the project. When a test loads a file from outside the project
  directory (the sibling package of a monorepo), the paths start at the deepest directory that holds
  the project directory and every file, so no page leaves the coverage directory. A module that is
  not a file (a `data:` or `blob:` URL, a module a plugin makes up) has one page next to the index.
- Every page carries its style (2.9 KB) and loads nothing, so a page opens alone and the directory
  can be an artifact of a CI run. It follows `prefers-color-scheme`, and on a narrow screen the index
  hides the counts and the bars.
- A page is written to a temporary file next to it and renamed, so a reader never sees half a page.
  When a file cannot be written the run ends with `Failed to write coverage/src/math.ts.html` and
  exit code 1, in a serial run and under `--parallel`.

It is one more consumer of the reports that the other two reporters print, so it follows
`--parallel` (the coordinator writes it from the merged reports), `collectCoverageFrom`,
`coveragePathIgnorePatterns`, the ignore hints and `coverageThreshold` without a line of its own for
any of them. The tests hold it to that: the marks of every row are compared with the `DA` records of
`lcov.info` of the same run, the numbers with the table.

What the pages do not show, and why. There are no hit counts. The number after the comma in Bun's
`DA:<line>,<n>` is not how often a line ran: it counts the bytes of the executed blocks that map to
the line (`DA:2,13` for a `return a + b;` that ran once), so only zero and not zero mean something,
and that is what a mark is. The marks also make visible what the table only hints at: for a function that
never ran, the report has the lines around its start and not its body, so the body has no mark, and
the line above the function can be red (upstream has oven-sh/bun#41528 open for line attribution).
The docs say so instead of promising that red means "did not run".

A page has a note in place of the source when the source on disk is not what the line numbers
count: the file cannot be read, the module is not a file, the file has fewer lines than the last
line the report marks (a test rewrote it), `coverageIgnoreSourcemaps` is set, or the file is a
`// @bun` bundle that names a source map of its own (Bun then numbers the lines of the sources the
bundle was made from). The ranges at the top are plain text then, as there is no line to link to.

The names of the pages. A segment of a path keeps its bytes except the ones Windows forbids
(`< > : " | ? *`, `\`, control characters), which become `_`. `.`, `..` and the device names of
Win32 (`aux`, `nul.js`) get a `_` in front, a directory that ends in a dot or a space gets one
behind, a segment is cut at 200 bytes, and two pages that end up with one name (also when they only
differ in case) are numbered: `a_b.ts.html`, `a_b.ts-2.html`. Every file of the report ends in
`.html`, so a directory that does (and one named `lcov.info`) gets a `_` too, and a page can never
be where the index or a directory has to be. A path that does not fit a path buffer with the
coverage directory in front of it loses its directories instead of failing the run.

How it is made. The renderer is `src/sourcemap_jsc/CodeCoverageHtml.rs` (417 lines with the style
sheet and the script), next to the `text` and `lcov` modules, because the fields of a `Report` are
private to that crate. The rows of a page are not split by a rule of its own: they come from
`LineOffsetTable::generate`, the table that numbers the lines of the report, so a row is a line of
the report by construction. `src/runtime/cli/test/CoverageHtml.rs` (336 lines) lays the pages out,
reads each source the way the module loader does (a UTF-16 file with a byte order mark is
converted), and writes the files. The hook is three lines in `print_coverage_reports_`, which the
serial runner and the `--parallel` coordinator both go through. The error of that path was a bare
`bun_sys::Error` printed as "Failed to write lcov.info" at two places, and is now a `ReportError`
that names the file.

What a run without the reporter pays: one more `bool` in `Reporters` and one branch after the lcov
branch. What a run with it pays: one read of every source file and one page, 78 bytes of markup for
a line on top of its text. For 2000 files (240,000 lines, 9.4 MB) the debug build needs 38 to 42
seconds with `--coverage-reporter=lcov` and 45 seconds with `html` (27 without coverage), and writes
42 MB. No release build was made, so there is no number for a release binary: not for the time and
not for what the two modules add to its size.

A review pass (four readers with the debug build, each with an area: the Rust code, the contents of
the pages, the file system, and the tests and docs; 87 minutes, 474 commands, 39 findings) found
these, all fixed in this commit and with a test unless it says otherwise:

- The run never ended when the coverage directory was a dangling symlink. `File::make_open` makes
  the directories with `bun_paths::make_path_with`, which goes back and forth between the link
  (`EEXIST`) and its child (`ENOENT`) for ever. The pages are now opened and their directories made
  the way the lcov reporter does it, which ends with `ENOENT`.
- The first version split lines by its own rule. The line table reads a `\n` after a byte such as a
  Latin-1 `é` as a part of that character, so in such a file every mark was one row off.
- A UTF-16 source, which Bun loads, was shown byte by byte.
- For a module that is not a file, a file of that name in the working directory was shown as its
  source. A `data:` URL became a directory for each `/` in it (470 for a URL of 3.9 KB).
- The temporary files were named by the process id, as the `--timings` file is. Two runs in two
  containers that share a directory have the same id. They have a random name now, as the one of
  `lcov.info`.
- The bar was a `<meter>`, whose colour could contradict the number beside it (yellow at a
  threshold of 1.0). It is a `<progress>` in the colour of the number.
- The index said it was sorted by name and was sorted by path, which differs for a file outside the
  project. After "filter, open a page, Back" Chrome restores the text of the filter after the script
  has run, and the list was whole again (checked by hand, as the script has no test: see below).
- The links of the uncovered ranges led nowhere on a page without source. A bundle with its own
  source map was shown with the line numbers of other files painted on it.
- A source path of 4061 bytes, which is fine for the other reporters, failed the run.
- The docs said that red means "executable and did not run", which the fixture of the tests
  disproves, linked to an anchor that does not exist, and had a `bunfig.toml` snippet that writes
  nothing as written (`coverageReporter` does not turn coverage on).
- Tests that could not fail: the marks of the line-ending test came from `lcov.info` of the same
  run alone, the regular expression of the index took either colour, and nothing looked at the
  totals of a page, at `--coverage-dir`, or at a failure under `--parallel`.

Found on the way, in upstream and not in this stack. All four are reproduced on the released
1.4.3-canary.1+367d939d9. They were handed to the hand-off of this session, which took none, so
they are written down here:

- `bun test --coverage-reporter=lcov` leaves a `.lcov.info.<hex>.tmp` in the coverage directory on
  every run after the first. `write_lcov_report` moves its temporary file with `move_file_z`, which
  swaps the two names when `lcov.info` exists, and the old file stays under the temporary name.
- The loop above is in a helper that upstream uses too. When `link` is a dangling symlink,
  `bun test --timings=link/sub/t.json --update-timings` and
  `bun build --metafile=link/sub/meta.json` never return.
- `bun test --coverage` panics (`range end index 6748 out of range for slice of length 4096`) when
  a test imports a module from a `data:` URL that is longer than a path buffer. The table and
  `lcov.info` pass the URL to `resolve_path::relative`. The html reporter does not, and gets through.
- A map that comes from a file's `sourceMappingURL` is parsed with `i32::MAX` for the number of
  lines, and the report of that file is sized by it: two bit sets of 2^31 bits and 8 GB of zero
  pages for the hits. For a bundle of 9 lines that is 1.5 seconds in a serial run and 45 seconds
  under `--parallel=2`, where every worker sends all of it to the coordinator. This is why the test
  for such a bundle is skipped in debug and ASAN builds, where the walk takes 16 seconds.

Not done, and not checked.

- The script of the index has no test. A DOM to run it in costs the debug build 17 seconds to
  import (happy-dom). It was run in Chrome 153 through `Bun.WebView`: sort by each column in both
  directions, filter, filter and Back, the links in both directions, the anchor of a line, dark
  mode, a width of 400 pixels.
- No syntax highlighting, no execution counts (see above), no branches, no page for a directory.
- A file that the `onLoad` of a plugin rewrites is shown as it is on disk, with the marks of what
  the plugin returned, unless that is longer than the file. The report has no way to tell.
- The pages of an earlier run are not deleted, and a run with nothing to report writes nothing, so
  the directory can hold an index that is older than the run. The docs say to delete it first.
- When a page cannot be written, a serial run exits before the JUnit or JSON report, the timings
  and the record of `--last-failed` are written. That is what a failure to write `lcov.info` does
  today. `--parallel` writes them first.
- `--coverage-reporter` and `--coverage-dir` on the command line lose to `coverageReporter` and
  `coverageDir` in `bunfig.toml`. That is upstream's order, and oven-sh/bun#44682 changes it.
- A threshold that fails ends the run with exit code 1 and no message when the text reporter is
  off, as with `lcov` alone.
- Built and run on Linux x64 only. The Windows rules for names are code that was read, not run:
  the tests for them run on POSIX, and the one test for a dangling symlink is skipped on Windows.
  `completions/bun-cli.json` was edited by hand, not generated.
- No design check was run before the code: the reporter has one place to live, next to the other
  two. The shape of the report (an index and a page for each file, under the coverage directory, as
  Istanbul's `html` reporter has it) is this commit's own choice.

Tests are in `test/cli/test/coverage.test.ts`: 15 in a block of their own and one with the
`collectCoverageFrom` tests. All 16 fail on the released binary. The debug build passes 15 and
skips the one for the bundle (it passed there once, in 16.8 seconds, before it was skipped). The
whole file passes there (65, 1 skipped) with a timeout above the default: eight of its older tests
need more than the 5 seconds of a local run in a debug build. `test/internal/source-lints/` passes
with the released binary (178). With the debug build four of its tests time out and the rest pass.

Rebase notes: 49 patches onto oven-sh/bun 408c9374b2, no conflict, nothing dropped. The run of
2026-10-13 was still under way when this one started. Three and a half hours into this run it
pushed `testMatch` and a change to the `--last-failed` patch, on the base of the day before. This
run had rebased the 48 patches it found in the morning, and found out when its push was refused.
It rebased the 49 of that push, which was clean, and put this commit on top, where `SOUP.md` was
the one conflict (two entries at the same place). Two sentences of the `testMatch` entry are
reflowed in its commit: prettier does not take a code span that runs over the end of a line. The
stack of 50 builds. On it the tests of this commit, the `testMatch` tests (31), the `--last-failed`
tests (8) and the source lints pass. The three workflows of the fork were green on the push before
this one.

Files: `src/sourcemap_jsc/CodeCoverageHtml.rs` (new), `src/runtime/cli/test/CoverageHtml.rs` (new),
`src/sourcemap_jsc/CodeCoverage.rs`, `src/runtime/cli/test_command.rs` (`ReportError`,
`average_fraction`, the hook), `src/runtime/cli/test/parallel/aggregate.rs`,
`src/runtime/cli/Arguments.rs`, `src/runtime/cli/mod.rs`, `src/bunfig/bunfig.rs`,
`src/options_types/code_coverage_options.rs`, `docs/test/code-coverage.mdx`,
`docs/test/configuration.mdx`, `docs/runtime/bunfig.mdx`, `docs/snippets/cli/test.mdx`,
`completions/bun-cli.json`, `test/cli/test/coverage.test.ts`.

### 2026-10-15: `Bun.unescapeHTML()`

`Bun.escapeHTML()` has been in Bun since the early releases, and nothing went the other way.
`HTMLRewriter` hands back the text of a page as it is written in the document, so `text.text` is
`Tom &amp; Jerry` and `el.getAttribute("href")` is `/search?q=1&amp;lang=en`. Feeds, scraped pages
and the HTML bodies of mail are the same. To get the text a person reads, a script installs `he`,
`html-entities` or `entities`, although the table of the 2,125 named references of HTML has been in
the binary since `Bun.markdown`. Now:

```ts
Bun.unescapeHTML("&lt;p&gt;Tom &amp; Jerry&lt;/p&gt;"); // "<p>Tom & Jerry</p>"
Bun.unescapeHTML("caf&eacute; &#9749; &copy 2026"); // "café ☕ © 2026"
Bun.unescapeHTML("5 &lt 6, &bogus; & co"); // "5 < 6, &bogus; & co"

// the value of an attribute
const href = el.getAttribute("href"); // "/search?q=1&copy=2&amp;lang=en"
Bun.unescapeHTML(href); // "/search?q=1©=2&lang=en"
Bun.unescapeHTML(href, { attribute: true }); // "/search?q=1&copy=2&lang=en"
```

It reads a character reference the way the HTML tokenizer does, which is what `he.decode()` and
`entities.decodeHTML()` implement too:

- A name with its `;`: all 2,125 of them, case-sensitive, one or two code points each
  (`&NotEqualTilde;` is two, `&Afr;` is outside the BMP).
- The 106 names of HTML 4 also without their `;` (`&amp`, `&copy`, `&nbsp`). The longest name that
  matches wins and what follows it is text: `&notin;` is `∉`, `&notit;` is `¬it;`.
- `&#38;` and `&#x26;`, with or without the `;`. `&#0;`, a surrogate and a number above U+10FFFF
  are U+FFFD, and 128 to 159 are read as Windows-1252 (`&#150;` is `–`), as pages written on Windows
  meant them.
- Everything else stays as it is, `&` included, so no input throws.
- `attribute: true` adds the rule of the tokenizer for attribute values: a name without its `;` is
  not a reference when `=`, a letter or a digit follows it. That rule exists for query strings, and
  it is why the option is there: `HTMLRewriter` returns attribute values raw, and decoding an `href`
  as text turns `&copy=2` into `©=2`.

Non-string arguments are converted to a string first, as in `Bun.escapeHTML()`. A string without a
reference is returned as it is and nothing is allocated for it. Otherwise the output is allocated
once at the length of the input, because no reference is shorter than what it stands for, and the
string is handed to JavaScriptCore without a copy. The decoder is generic over the two kinds of
JavaScript string. A Latin-1 string stays Latin-1 until a reference names a character Latin-1 does
not have, so `caf&eacute;` costs one byte per character and `&hearts;` still works, and a UTF-16
string is read as UTF-16, so a lone surrogate next to a reference passes through untouched.

The named references come from `bun_md::entity::lookup`, which is now public; the new code adds the
list of the 106 HTML 4 names and the 32 code points of the Windows-1252 block. While it was written,
the function was compared with `entities` 4.5.0 (`decodeHTML` and `decodeHTMLAttribute`) on every
name with and without its `;` in front of twelve different characters, on the numeric edge cases, and
on 300,000 random strings of fragments: 703,958 comparisons, no difference. The test in the
repository does not depend on that package. It has the cases by hand, the 106 names, a round trip
through `Bun.escapeHTML()`, both string kinds with a reference at every offset of the first 70, and
`HTMLRewriter` output for text and for an attribute.

Not done: the function takes a whole string, so a caller has to join the chunks of an
`HTMLRewriter` text node first (the docs say so and show how). There is no strict mode that
reports a malformed reference.

Rebase notes: oven-sh/bun#44968 landed upstream the evening before. It consolidates 597 package
manager pull requests in one commit that touches 699 files, and twelve patches of this stack needed
a hand merge because of it and of a few smaller upstream changes of the same day. Six were ported
again onto rewritten upstream code: `bun outdated --json` (the table is built from
`DeclaredDependencies` now, and the JSON rows are kept beside it), the "did you mean" note of `bun
pm` (upstream's dispatch is kept and the candidates come from a list, see that entry),
`publishConfig` overrides (`edit_root_package_json` was rewritten), `#semver:` for git dependencies
(the enqueue code was reshaped; the refresh of a cached clone is upstream's now), trusted publishing
(`publish()` was rewritten, the exchange now also runs once per package under `--recursive`) and zip
in `Bun.Archive` (the extraction writes through upstream's new sparse-aware writer). The patch of
2026-09-25 was dropped in that push and is back since a later push of the same day (see its entry).
After the rebase the tests of every merged patch pass. The other test files of the stack were run as
well. What does not pass in them is the debug build being slow (timeouts, and one test that needs a
worker process to start within 200 ms), one inline snapshot that expects colours, and a MySQL login
that this machine does not have.

Files: `src/runtime/api/unescape_html.rs` (new), `src/runtime/api.rs`,
`src/runtime/api/BunObject.rs`, `src/jsc/bindings/BunObject.cpp`,
`src/jsc/bindings/BunObject+exports.h`, `src/md/lib.rs`, `src/md/entity.rs` (`lookup` is public),
`packages/bun-types/bun.d.ts` (`unescapeHTML`, `UnescapeHTMLOptions`), `docs/runtime/utils.mdx`,
`docs/runtime/html-rewriter.mdx`, `docs/runtime/bun-apis.mdx`,
`test/js/bun/util/escapeHTML.test.js`, `test/integration/bun-types/fixture/bun.ts`.

### 2026-10-15: a real `performance.eventLoopUtilization()`

`performance.eventLoopUtilization()` of `node:perf_hooks` says which share of its time the event
loop spent working and which share it spent waiting for events. It is what a server reads to shed
load before it falls behind. In Bun it was a stub that returned `{ idle: 0, active: 0, utilization:
0 }` for every call, and the compatibility page said so. A program that reads it does not fail: it
sees a loop that is never busy. oven-sh/bun#34068 reports it for `@fastify/under-pressure`, whose
load shedding never triggers on Bun. Now the numbers are real:

```js
import { performance } from "node:perf_hooks";

let last = performance.eventLoopUtilization();
setInterval(() => {
  const now = performance.eventLoopUtilization();
  const { utilization } = performance.eventLoopUtilization(now, last);
  last = now;
  console.log(`event loop ${(utilization * 100).toFixed(0)}% busy`);
}, 1000).unref();
// event loop 1% busy
// event loop 72% busy      <- a second with a 1.2 s synchronous loop in it
// event loop 2% busy
```

What it counts:

- `idle` is the time the loop of the calling thread was parked in its event provider: the wait of
  `us_loop_run_bun_tick`, which is `epoll_pwait2` on Linux, `kevent64` on macOS and the completion
  port on Windows, timed only when the call can block (not for a zero timeout, which is libuv's
  rule too). `active` is the rest of the time, `utilization` is
  `active / (idle + active)`. Time in `Bun.sleepSync`, in a synchronous file read or in
  `spawnSync` is active, as in Node.js: the loop is blocked, not waiting.
- The three ways to call it are Node's, ported from `lib/internal/perf/event_loop_utilization.js`
  with its order of checks: no argument for the totals, one earlier reading for the difference
  since then, two readings for their difference without a reading of the loop.
- Every thread has its own loop, so a `Worker` that calls it gets its own numbers.
- `performance.nodeTiming.idleTime` is the same count. `performance.nodeTiming.loopStart` is the
  time at which the loop began to count, and `-1` before. Both were the constant `1`.

What it costs, and the one place where it is not Node. Node.js lets libuv time the wait of every
loop from its start. Here a loop reads the clock for this only after something has asked. The
first call of `eventLoopUtilization()` (or the first read of `nodeTiming.idleTime`) asks, the loop
takes its origin the next time it polls for events, and until then the answers are zeros and
`loopStart` is `-1`. That is what Node.js answers until its loop has started, so the usual first
call, in the main script, reads the same in both. Two things differ. The time before the first
call is in no total, so a first call that comes late in the life of a process returns zeros once
where Node.js returns the totals since its loop started. And the immediates that the turn of the
first call queues run before the count begins, where Node's loop start comes before them. What a
loop that is never asked pays: two compares of one byte in each tick, on the cache line that the
tick writes `tick_depth` to. What a loop pays after it was asked: two clock readings for each tick
that can wait. `us_internal_loop_data_t` grows by 24 bytes, one per loop: a byte of state with its
padding and two 64-bit counts after the 64-bit field that ends the struct upstream. These are
counts from the code. There is no release build of this commit and no benchmark.

Upstream has this three times already, which I found after the code was written: the search before
the pick was of the source, where the stub is, and not of the pull requests. oven-sh/bun#32618 is
this account's own, from June, and was closed by the stale sweep on the day of this entry.
oven-sh/bun#44627 (open) does it for the main thread on Linux and macOS. oven-sh/bun#34424 (open,
from the bun team) has it inside a larger `worker_threads` change, which I have not read. By their
descriptions the first two time every tick that waits, for every loop, from its start, and #32618
stores the count with atomics so that a parent thread can read the loop of a worker. Several of its
automated reviews asked for a maintainer to look at the cost in the hot path. So this is a fourth
take, written without their code. What is new in it is the cost model: nobody pays who does not ask.
What it lacks that #32618 and #34424 have: `worker.performance.eventLoopUtilization()`, the parent's
view of a worker, is still the stub.

Tests. Node's own `test/parallel/test-perf-hooks-eventlooputilization.js` is vendored unchanged
(from `main` of nodejs/node on 2026-10-15). On the released 1.4.3-canary.1 it never ends: it waits
for idle time to appear. On the debug build of this commit it passed 25 of 25 runs, 6 of them with
the machine oversubscribed twice over. `test/js/node/perf_hooks/perf_hooks.test.ts` has three new
tests: the wait for a timer is idle and a synchronous loop is active, with the exact relations
between the three call forms and `nodeTiming`; a worker that never waits and a main thread that only
waits for it each see their own loop; two equal readings give `NaN`. All three fail on the released
binary and pass on the debug build, also under that load. The file passes (16), and so do
`bun-server.test.ts` (82), `worker_threads.test.ts` (153), the `setImmediate` and `performance`
timer tests and six vendored Node tests of `perf_hooks`, all on the debug build. The source lints
pass with the released binary (182), as the fork's workflow runs them. With the debug build two of
them time out. `setTimeout.test.js` and `setInterval.test.js` fail four leak tests on the debug
build. Their fixtures take the ASAN threshold only for a binary named `bun-asan`, and the debug
build is an ASAN build under another name: its RSS grew by 102 MB, which is between the two
thresholds (10 MB and 192 MB).

Not done, and not checked.

- `worker.performance.eventLoopUtilization()` (above). The other values of `nodeTiming` are still
  placeholders, and the Node additions to the global `performance` still appear only after
  `node:perf_hooks` was loaded.
- Built and run on Linux x64 only. Since the rebase of 2026-12-02 the count is in `loop.c`, around
  the wait of the tick that every platform shares since oven-sh/bun#49254 took libuv out of the
  Windows loop. Before that Windows read libuv's `UV_METRICS_IDLE_TIME`. Windows and macOS are
  type-checked and have not been run.
- No design check was run before the code. The measurement has one place to live (the wait itself).
  When the count starts was decided twice: the first version counted from the first call, and
  Node's test showed that `nodeTiming.loopStart` has to agree with the totals.

Rebase notes: two runs did the work of this day. This one and the run that pushed
`Bun.unescapeHTML()` started from the same stack and the same upstream commit (oven-sh/bun
5f5799ed16, 18 commits after the last base), and each rebased the 50 patches without knowing of the
other. This one found out when it fetched before its push. It took that push as its base and put two
commits on it: the patch of 2026-09-25, which the other run had dropped (see the note in its entry),
and this one. The rest of the stack is as the other run pushed it, and nothing is dropped any more.
A `git range-diff` of the two rebases shows 42 of the 49 patches they share as identical. Two more
differ only in the lines of this file around their entries. The other five were ported again onto
upstream's rewritten package manager (oven-sh/bun#44968) by both runs, and four of them to the same
design: a table of the subcommand words for the "did you mean" note of `bun pm`, the `publishConfig`
call in the new `edit_root_package_json`, `Scope::with_issued_token` and no early check for
credentials when an id token is on offer for trusted publishing, and the `#semver:` lookup inside
upstream's merged arm for GitHub and tarball dependencies. The fifth is `bun outdated --json`: the
version that is pushed keeps the version strings of the first pass, and this run's printed them from
the rows of the table. Upstream `main` has one commit more since (a407eae88a). The stack is not on
it.

On the stack as it is pushed, these pass on the debug build: `bun-lock` (317, with `--timeout
120000`), `bun-audit` (241), `bun-dedupe` (82), `bun-prune` (158), the `outdated` tests (38),
`bun-publish` (213), `bun-pm` (122), `bun-pack` (292), `bun-install-git-deps` (113),
`bun-install-offline` (11), `run_command` (22), `escapeHTML` (21), `worker_threads` (153),
`bun-server` (82) and `perf_hooks` (16). The bun-types test (22) and the source lints (182) pass
with the released binary. The three workflows of the fork were green on the push of the other run.

Files: `packages/bun-usockets/src/loop.c` (the count and `us_loop_idle_time`),
`packages/bun-usockets/src/internal/loop_data.h`, `packages/bun-usockets/src/libusockets.h`,
`src/uws_sys/InternalLoopData.rs`,
`src/uws_sys/Loop.rs` (`idle_time`), `src/runtime/node/node_perf_hooks_binding.rs` (new),
`src/runtime/node.rs`, `src/codegen/generate-js2native.ts`, `src/js/node/perf_hooks.ts`,
`docs/runtime/nodejs-compat.mdx`, `test/js/node/perf_hooks/perf_hooks.test.ts`,
`test/js/node/test/parallel/test-perf-hooks-eventlooputilization.js` (new, from Node.js).

### 2026-10-15: `bun pm sbom`, a software bill of materials from `bun.lock`

A software bill of materials (SBOM) lists what a project ships: every package with its version,
its hash, its license and the packages it depends on. Vulnerability scanners such as Grype, Trivy
and Dependency-Track read one instead of the project, and more and more customers ask a vendor for
one. npm has `npm sbom`. A Bun project had no `package-lock.json` to run it on, so it needed a
third-party generator that can read `bun.lock`. oven-sh/bun#8483 asks for the command. Now:

```sh
bun pm sbom > bom.json                            # CycloneDX 1.6
bun pm sbom --sbom-format spdx > bom.spdx.json    # SPDX 2.3
bun pm sbom --production --sbom-type application  # what the deployed application has
```

```json
{
  "bom-ref": "path-parse@1.0.6",
  "type": "library",
  "name": "path-parse",
  "version": "1.0.6",
  "scope": "required",
  "description": "Node.js path.parse() ponyfill",
  "authors": [{ "name": "Javier Blanco" }],
  "licenses": [{ "license": { "id": "MIT" } }],
  "purl": "pkg:npm/path-parse@1.0.6",
  "hashes": [
    { "alg": "SHA-512", "content": "19298e4f611b1eb20d05ff5247b08310…" }
  ],
  "externalReferences": [
    {
      "type": "distribution",
      "url": "https://registry.npmjs.org/path-parse/-/path-parse-1.0.6.tgz"
    },
    { "type": "vcs", "url": "https://github.com/jbgutierrez/path-parse.git" }
  ],
  "properties": [
    { "name": "cdx:npm:package:path", "value": "node_modules/path-parse" }
  ]
}
```

What is in the document, and where it comes from:

- The packages are the ones that `bun install` with the same flags links on this machine. The
  command uses the walk of `bun install --production` and `bun pm licenses`
  (`lockfile::reachable`), so `--production`, `--omit`, `--cpu` and `--os` mean what they mean
  there. In a workspace package, the document is about that package and what it depends on.
- Name, version, hash, tarball URL and the dependency graph come from `bun.lock`. The command works
  without `node_modules`. Without a `bun.lock` it reads the lockfile of npm, yarn or pnpm, as
  `bun install` does, and writes nothing.
- License, author, description, homepage, repository and issue tracker come from the `package.json`
  of each installed package, through the lookup of `bun pm licenses` (hoisted tree, isolated store).
  Without `node_modules` the document has none of these, a warning on stderr says so, and the
  document carries `"phase": "pre-build"`.
- A license is classified with the SPDX license list 3.29.0, which is the list of the CycloneDX 1.6
  schema: an identifier in the spelling of the list (`mit` becomes `MIT`), a valid SPDX expression
  (`(MIT OR Apache-2.0)`), or a name for any other text (`SEE LICENSE IN LICENSE.md`). The list is
  a text file in the binary (740 licenses and 86 exceptions, 11,107 bytes).
- The package URL is `pkg:npm/...`. A git dependency has `?vcs_url=`, a tarball URL has
  `?download_url=`, a private workspace has none. The repository of a git dependency is the https
  form that `bun install` clones from first (`Repository::try_https`).
- The user name and the password of a URL in `bun.lock` are not written to the document. A
  tarball dependency on `https://user:token@host/pkg.tgz` would put the token into a file that is
  made to be handed to other people.
- Scope and relationships follow `npm sbom`: a package that only `devDependencies` lead to has the
  property `cdx:npm:package:development`, a package that only `optionalDependencies` or optional
  peers lead to has the scope `optional`, and so has one that `devDependencies` lead to one way and
  `optionalDependencies` another way. SPDX has `DEPENDS_ON`, `DEV_DEPENDENCY_OF`,
  `OPTIONAL_DEPENDENCY_OF` and `HAS_PREREQUISITE` (a peer). When two dependencies of one package
  lead to the same package, the stronger one stands.
- `--sbom-format` and `--sbom-type` have the names and values of `npm sbom`, so a script written
  for npm works.

How it was checked:

- The documents of eleven projects, one of them with 799 components from the public registry,
  validate against the official JSON schemas of CycloneDX 1.6 and SPDX 2.3. The validator was ajv.
  Its `iri-reference` format takes registered schemes only, so `git+https:` fails it. The check
  used the RFC 3986 pattern of ajv-formats in its place.
- The embedded list was compared with the `license.id` enum of the CycloneDX schema: 826
  identifiers, no difference.
- For four projects whose dev, optional and peer dependencies overlap, the components, their
  scopes, the development property and the dependency edges are the same as in `npm sbom` 11.16.0.
- With `--omit`, the two differ on those projects. npm filters with a query selector and leaves
  out a direct devDependency that an installed package depends on too, although
  `npm install --omit=dev` installs it. `bun pm sbom` with a flag lists what `bun install` with
  that flag links. That was compared with `node_modules` for both linkers and five sets of flags:
  40 runs, no difference.
- The 22 tests in the repository do not depend on the schemas or on npm. They compare whole
  documents by value.

An open upstream pull request, oven-sh/bun#29512, adds a command of the same name. It was opened
on 2026-04-20 by the account that maintains this fork, has no review from a maintainer and
conflicts with `main`. It was found after this commit was written, and the two share no code. That
one reads `bun.lock` only, so its documents have no license, author or description. It lists every
package of the lockfile, has the flags `--format` and `-o`, writes CycloneDX 1.7 and gives
devDependencies the scope `excluded`. Its 67 review threads were read as a checklist for this
commit. What they found there is handled and tested here: the scope of a package that a dev path
and an optional path lead to, optional peers, two edges to one package, unique identifiers after
the SPDX character rules, the percent-encoding of versions, and a run from a workspace directory.

Costs for the commands that do not use it: two entries in the flag table of `bun pm`, and the
license list and the code in the binary. The size of the code was not measured, no release build
was made. `bun pm licenses` shares its `package.json` lookup now (`InstalledPackages`); its 82
tests pass unchanged.

Not done: no `--filter` (the command refuses it, as every `bun pm` command but `licenses` does),
no `-o` (the document goes to stdout), no CycloneDX XML, no SPDX 3. Licenses come from
`package.json` only, not from `LICENSE` files. A `file:` dependency that is not private gets a
`pkg:npm` package URL, as in `npm sbom`, although it may not be that npm package. A failed write to
stdout is not reported, as in every `bun pm` command. Not run on Windows or macOS. No design or
self-review workflow ran for this commit, because the shared GitHub token was at its rate limit
during the run. Three local review passes read the diff instead, and their findings are in the
commit: credentials in URLs, a depth limit for the license parser, stricter URL checks, the https
form of git URLs, and the line endings of the embedded list.

Notes on the day: three runs worked on this day, and the two entries above have the notes of the
other two. This run was started by hand, rebased the stack on its own, and found their pushes when
it fetched. It took their stack as it is, rebased it onto the one commit that upstream `main` has
gained since (a407eae88a, no conflicts), and put this commit on top. Its own port of the patch of
2026-09-25 is not used. The two ports differ in one piece of code, which this push adds to the
pushed one: when the sides of a conflicted lockfile cannot be merged, `load_conflicted` takes back
the `npm:` aliases that the package manager recorded while it read the sides. No test covers that
path. `cargo clippy --workspace` showed nine errors of upstream's lint level in seven patches:
`--watch-path`, `testMatch`, `collectCoverageFrom`, `globalName`, `kill()` for `$`, the HTML
coverage reporter and the patch of 2026-09-25. The lint job of upstream runs on pull requests only,
so this fork had never run it. Each one is fixed in the commit it belongs to, and the workspace is
clean now. One test of the `kill()` patch failed in two of five runs: it counted one file descriptor
fewer after its rounds than before them. Its first count is taken after a collection now, as its
second one is, and 20 runs passed.

Files: `src/runtime/cli/pm_sbom_command.rs` (new), `src/runtime/cli/spdx-license-ids.txt` (new),
`src/runtime/cli/pm_licenses_command.rs` (`InstalledPackages`, `PackageInfo` with `repository`,
`bugs`, `private`), `src/runtime/cli/package_manager_command.rs`, `src/runtime/cli/mod.rs`,
`src/install/PackageManager/CommandLineArguments.rs` (`--sbom-format`, `--sbom-type`),
`src/install/PackageManager.rs` (help), `src/install/lockfile/reachable.rs` (`edges_from`),
`src/install/lockfile/Package/Meta.rs` (`integrity()`), `src/install/integrity.rs` and
`src/install/resolution.rs` (visibility), `src/runtime/shell/builtin/ls.rs` (`civil_from_days` is
`pub(crate)`), `.gitattributes`, `docs/pm/cli/pm.mdx`, `completions/bun.{zsh,bash,fish}`,
`completions/bun-cli.json`, `test/cli/install/bun-pm-sbom.test.ts` (new).

### 2026-10-16: `while` and `until` loops in Bun Shell

Bun Shell got `for` on 2026-09-23, and that entry ended with "`while` and `until` are not supported
yet". They are the loops a script uses when it does not know how often it has to go around: wait
until a server answers, run a flaky step again until it passes, poll for a file.
`` $`until curl -sf localhost:3000; do sleep 1; done` `` answered `bun: command not found: until`,
then the same for `do` and `done`, and a `package.json` script with such a loop worked on Linux and
macOS, where `bun run` hands it to `sh`, and failed on Windows, where `bun run` uses Bun Shell. Now:

```ts
import { $ } from "bun";

// wait for a server to come up
await $`
  until curl -sf http://localhost:3000/health; do
    echo waiting for the server
    sleep 1
  done
`;

// run a flaky command again until it passes
await $`until bun test integration.test.ts; do echo "failed, trying again"; done`;

// an endless loop with a way out
await $`
  while true; do
    bun run sync.ts && break
    echo "sync failed, next attempt in 5 seconds"
    sleep 5
  done
`;
```

```json
{
  "scripts": {
    "test:retry": "until bun test; do echo retrying; done"
  }
}
```

`while` runs its body for as long as the condition exits with 0, `until` for as long as it does
not. The condition is a list of commands like the one of `if`, so it can be a program, a `[[ ]]`
test, a pipeline or several commands, of which the last one decides. The loop exits with the status
of the last command its body ran, or 0 if the body never ran. It can be a member of a pipeline, an
operand of `&&` and `||`, the condition of an `if`, and it nests with `for` and with itself.
`break [n]` and `continue [n]` work in the body and, as in bash, in the condition.

Every test script that bash can run (38 of them) was run in bash 5.2 first, and the test expects
what bash printed. The one difference is the text of the warning for a `break` outside a loop, which
the `for` patch chose. The cases that are not obvious are all about a `break` or `continue` in the
condition, and they follow from how bash's `execute_while_or_until` is written:

- The condition is inside the loop, so `break` there ends the loop and does not warn.
- `continue` in the condition starts the next round. `while continue; do ...; done` never ends.
- A condition that ends the loop uses the jump up, whichever it is: `until continue; do ...; done`
  ends at once, because `continue` succeeds and a condition that succeeds ends an `until`.
- Otherwise the body counts as run with the status the condition left, which is why
  `while break 0; ...` exits with 0 and `until break 0; ...` with 1.

How it is built:

- Parser. `while` and `until` join the reserved words of `if` and `for` (`IfClauseTok`), so they
  are only reserved where a command can start (`echo while until` prints both), and an interpolated
  `${"until"}` is data. The clause is two statement lists, parsed with the function that parses the
  lists of `if`. An empty condition, an empty body, a missing `do` or `done` and `done > file` are
  parse errors that say what is expected. Loops nest by recursion in this parser, so more than 128
  of them inside each other (`for` included) are a parse error and not a stack overflow.
- Interpreter. A `While` state next to `For`: run the statements of the condition, look at the
  status of the last one, run the statements of the body, go around. `until` is the same state
  with the test inverted. It takes the `LoopJump` that `break` and `continue` leave in the shell
  environment the way `For` does, plus the rules above for a jump that arrives from the condition.
  A statement without a command (`;;`) has no status, so it cannot decide the loop.
- A reader that is gone. bash dies of SIGPIPE when `while true; do echo y; done | head -n 3` writes
  its fourth line. Bun Shell runs `echo` in its own process, where the write only fails, and a loop
  without an end would go on failing for good. So a loop, `for` too, ends when a builtin in it has
  written to a stdout or stderr that nothing reads any more (`IOWriter` already knew).
- The event loop. A loop of builtins never waits for anything, and `while true; do true; done`
  would keep the thread for good: no timer, no I/O, no `.kill()`. Loops give the event loop a turn
  every 128 rounds through the task `for` already used.

The diff then went through an adversarial review: four readers with bash as the reference and the
ASAN build, one each for semantics, the state machine, the parser, and the tests and docs. It ran
600 generated scripts against bash without a difference in what the loops do, and it found what the
tests had not. All of this is fixed in this commit or, where `for` had the same fault since
2026-09-23, in the `for` patch:

- The dead reader above: the first version never ended in `| head`.
- `bun script.sh` and `bun run` use a small event loop of their own that only polls when no task is
  queued, and a loop that puts itself back every 128 rounds is always queued. Other pipeline
  members stalled, children that had exited were not reaped and Ctrl+C was swallowed. The task now
  polls before it queues itself. The test is a loop of builtins that can only end once the other
  side of its pipeline has seen a program exit.
- The 128 rounds were counted per loop, so loops nested with fewer rounds each never gave the event
  loop a turn: 200,000 rounds ran to their end inside `.run()` and a `.kill()` after 100 ms did
  nothing. The count is one per script now.
- A compound command that is a pipeline member (`( ... ) | cat`, a loop, an `if`) starts outside of
  every loop in bash, so `break` in it warns and a count stops at the member. Only a simple
  `break | cat` stays silent. `for` had counted the loops around the pipeline for both.
- One of the new tests was a race between `setImmediate` and a `stat` on the thread pool and failed
  6 to 10 of 60 reruns. It is deterministic now, and the tests that used `while true` where the end
  was not the point count to a bound, so a regression fails an assertion and does not hang.

The review also hit faults of upstream's shell that this change makes easier to meet. They
reproduce on released bun, so they are upstream's to fix and are not patched in this stack: a tab
is not whitespace for the lexer (a tab-indented loop body is `command not found`), a `# comment` at
the end of a line swallows the newline, a newline after `&&`, `||` or `|` is a parse error,
``x=`cmd` `` is broken, a reserved word right after a compound command is taken for a command
(`fi done` needs a `;`, and `done extra` runs `extra`), and a second builtin that reads the same
pipe waits forever (`seq 1 5 | while ...; do head -n 1; done`).

Found on 2026-10-18. The run that started on the evening of 2026-10-15 built these loops a second
time, did not know of this entry, and never pushed: its self-review took 58 hours and sent the
commit back. Three of the review's findings are about this implementation as well. All three were
confirmed on a debug build of this stack, and the first one is fixed:

- Two loops in one pipeline could hold each other back. A loop that comes back from its turn of the
  event loop asked the count of the script again, and a loop on the other side of the pipe could
  have filled it in the meantime by counting its 128 rounds and then waiting for a write. The
  script below printed its three `pass` lines after the forty others, with stderr on a pipe, under
  `bun exec` and from `$`. bash prints them in between. The count now starts again when a loop
  comes back (`Interpreter::loop_round_resumed`, in the `for` patch), and under `bun exec` the
  lines are the 3rd, 5th and 7th. The test is in `for_loop` and fails without the change.

  ```sh
  for a in $(seq 1 40); do for j in $(seq 1 127); do true; done; echo a$a 1>&2; done |
    for i in 1 2 3; do echo pass$i 1>&2; done
  ```

- With a loop that has no end, two of the lexer faults named above are no longer an error message.
  They are a script that never ends. A body that is indented with a tab,
  `while true; do<newline><tab>break<newline>done`, looks up `\tbreak` for good, and a body line
  `echo once # note` before `break` runs `echo once break` for good. bash ends both. So does the
  released 1.4.2, which prints its errors and goes on. The fixes are open upstream as
  oven-sh/bun#43861 and oven-sh/bun#41468 and are not in this stack. Until they land, a `while true`
  in a script file needs spaces for its indent and comments on lines of their own, and the docs
  say so now.
- `while ! cmd; do ...; done && next` prints `command not found: !` once, ends the loop with 0 and
  runs `next`. The released 1.4.2 fails with 1 there, and bash waits. Bun Shell has no `!`, and
  oven-sh/bun#43922 (open) makes it a parse error. The docs now say to write `until cmd`.

The same push repairs the `bun-types` workflow of the fork, which was red since the push of
2026-10-18. A new test of upstream (oven-sh/bun#45794) lists every bindgen schema next to the type
that `bun-types` publishes for it. Three schemas of this stack were missing from the list:
`CSVObject.bind.ts`, `INIObject.bind.ts` and `node_sea.bind.ts`. Each of the three patches adds its
line now, and the test passes with the released binary (24 of 24).

Not done: arithmetic expansion (`$((i + 1))`) and `read`, which the other classic `while` loops are
made of (`for i in $(seq 1 10)` covers the counting ones), and redirecting a whole loop
(`done < file`), which is a parse error that says so, as it is for `for`. `exit` does not leave a
loop: in Bun Shell it ends only its own command, on purpose, so `while true; do ...; exit 1; done`
never ends, and the docs say to use `break`. `sleep` is not a builtin, so the delay in a polling
loop is the program of the system, and Windows has none: the docs say to run
`bun -e "await Bun.sleep(1000)"` there. A `sleep` builtin is the obvious next step.

Rebase notes: upstream moved 15 commits, and three of them reached into the stack:
oven-sh/bun#45104 (one bindgen for everything), oven-sh/bun#45307 (fixes after the package manager
consolidation, with a new git runner and a new pack flow) and the WebKit upgrade of
oven-sh/bun#45303. 13 of the 53 patches needed a hand, 9 for conflicts and 4 more to compile:

- `ignore` for `Bun.Glob`: the scan options are a bindgen schema now (`Glob.bind.ts`), so `ignore`
  is a union of a string and an array of strings there and the Rust side gets it converted. The
  type error is bindgen's (`ERR_INVALID_ARG_TYPE`, "GlobScanOptions.ignore must be of type string
  or array of string"), and the test expects that text.
- zip in `Bun.Archive`: upstream gave the tar reader an `npm` mode and rewrote the read loops, so
  `open_read` takes both flags. A new upstream test (a tar hard link whose header states a size has
  no bytes) showed that "read every entry to its end" was too much: a reader now reads to the end
  only when the header states a size above 0 or no size at all, which is the streamed zip case the
  rule was for (`Entry::size_is_set`). `extract()` with a glob is upstream's code again plus that
  test.
- `publishConfig` overrides: `pack()` now lists the files before it edits a copy of the manifest.
  The overrides are applied to a copy before the listing as well, so an overriding `bin` is still
  the one that is packed. A workspace that is packed as a bundled dependency gets its own overrides
  (new test).
- `#semver:` for git dependencies: the `Tags` step is back in upstream's new git runner, and a
  `github:` dependency waits for its tags with upstream's `wait_for_remote_task`.
- `bun pm sbom`: upstream's `bun pm licenses` now lists a package whose installed copy has another
  version, so the shared `InstalledPackages` hands that copy back too (`read_or_other_version`)
  and `sbom` keeps asking for the locked version.
- Merged `bun.lock`, `engines.bun`, `import.meta.glob()` and `eventLoopUtilization()`: context
  only. The first also needed its field in a new `LoadResultOk` initializer.
- Trusted publishing: `AsyncHTTP::init_sync` has a proxy settings argument.
- `collectCoverageFrom` and `Bun.msgpack`, for the new WebKit: `VM::clearSourceProviderCaches()` is
  gone (the map is cleared directly), and `Latin1Character` is a type of its own (`byteCast`).

After the rebase the tests of these 13 patches pass, and so do the other test files of the stack
that were run (shell, bundler, Web Storage, Web Locks, EventSource, `Bun.Queue`, JWT, CSV, INI,
S3 metadata, watch, coverage, `bun pm`, `bun outdated --json`, SOCKS5, sqlite functions, streams).
What does not pass is the machine: six recursive scans of the repository in `scan.test.ts`, one
`bun pm pack` lifecycle test under load and two source lints of the new type checker's parser run
out of their 5 or 30 seconds in the debug build and pass alone or with a longer timeout,
`test/cli/install/semver.test.ts` cannot load the `semver` package this checkout never installed,
and `sql-debug.test.ts` has no MySQL login here.

Files: `src/runtime/shell/states/While.rs` (new), `src/runtime/shell/states/For.rs`,
`src/runtime/shell/states/Pipeline.rs`, `src/runtime/shell/states/Async.rs`,
`src/runtime/shell/interpreter.rs`, `src/runtime/shell/mod.rs`, `src/runtime/shell/IO.rs` and
`src/runtime/shell/IOWriter.rs` (`has_broken_pipe`), `src/runtime/shell/builtin/break_continue.rs`
(comment), `src/shell_parser/parse.rs`, `src/shell_parser/json_fmt.rs`, `docs/runtime/shell.mdx`,
`test/js/bun/shell/bunshell.test.ts`, `test/js/bun/shell/parse.test.ts`,
`test/js/bun/shell/leak.test.ts`. In the `for` patch: `src/runtime/shell/dispatch_tasks.rs`,
`src/runtime/shell/interpreter.rs` (`loop_round_should_yield`), `src/runtime/shell/states/For.rs`,
`src/runtime/shell/states/Pipeline.rs`, `src/shell_parser/parse.rs` and its tests.

### 2026-10-17: optional route parameters for `Bun.serve`, `"/users/:id?"`

A route of `Bun.serve` takes parameters (`/users/:id`) and wildcards (`/files/*`), and a parameter
was always required. A list with pages, a page with an optional locale in front, or a collection
and its items under one handler took two keys with the same value, `"/posts"` and `"/posts/:page"`,
and then the handler was typed for neither of them. Hono, Elysia, Fastify and Express 4 write this
as `:page?`. In Bun that key was accepted and did something else: it declared a parameter whose
name is `page?`, so `/posts/2` answered with `req.params["page?"]` and `/posts` was not matched at
all. oven-sh/bun#17491 asks for the `?`. Now:

```ts
Bun.serve({
  routes: {
    // GET /posts    -> page 1
    // GET /posts/3  -> page 3
    "/posts/:page?": req => {
      // req.params.page is string | undefined
      const page = Number(req.params.page ?? 1);
      return Response.json({ page });
    },

    // GET /docs/routing     -> { page: "routing" }
    // GET /de/docs/routing  -> { lang: "de", page: "routing" }
    "/:lang?/docs/:page": req => Response.json(req.params),

    // every kind of route value
    "/items/:id?": { GET: listOrGet, POST: createOrReplace },
    "/dashboard/:tab?": dashboardHtml,
    "/legacy/:anything?": false,
  },
});
```

A segment that is a parameter name followed by `?` can be left out of the request, together with
the `/` in front of it. The parameter is then not a key of `req.params`, so `req.params.page` is
`undefined` and `"page" in req.params` is `false`.

It is done where the `routes` object is read, not in the router. `"/posts/:page?"` is replaced by
the paths it stands for, `"/posts/:page"` and `"/posts"`, and each of them goes on exactly as a key
that was written out: the same handler, method object, static `Response`, HTML import or `false`,
the same validation of the parameter names, and its own cached structure for `req.params`. The
router and the request path are not touched, so a server without such a route does one scan of
each route key for a `?` when it starts, and nothing per request. What follows from the expansion:

- The expanded routes rank like any other route. `"/posts/new"` wins over `"/posts/:page?"`, and a
  wildcard `"/posts/*"` only gets what neither of the two paths matches.
- A trailing slash is not optional: `"/posts/:page?"` does not match `/posts/`, because `"/posts"`
  does not.
- Several optional parameters are allowed, anywhere in the path. `"/a/:x?/b/:y?"` is four paths.
  Where two of the paths would match the same requests, as `/files/:dir` and `/files/:name` of
  `"/files/:dir?/:name?"` do, the one that fills the leftmost parameter is kept, which is what the
  pattern means when it is read as a regular expression (Express 4). So `/files/a` sets `dir`.
- A route can have 8 optional parameters, which is at most 256 paths. A ninth is an error when the
  server starts.
- Only a `?` that ends a parameter segment is read. `"/x/:id?.json"` and a `?` in a segment that
  is not a parameter mean what they meant before.
- A key that declares one of the expanded paths again for the same method is a duplicate like
  `"/a/:x"` next to `"/a/:y"`, and as there the key that comes later in `routes` wins. Keys for
  different methods do not collide: `"/posts": { POST }` and `"/posts/:id?": { GET }` both work.

`BunRequest<"/posts/:page?">` and the inferred type of a handler's `req.params` now have `page` as
an optional key (`{ page?: string }`). Before, the key of the type was `"page?"`.

Not done: a `?` does not make a wildcard or a fixed segment optional, and there is no syntax for a
default value or for a pattern the parameter has to match.

Rebase notes: upstream #45450 moved eighteen `Bun.*` functions to the bindings generator, and with
it `Bun.semver`, `Bun.CSRF` and `Bun.unsafe` became generated namespaces. Five patches needed a
hand merge:

- `Bun.semver.parse()` and `Bun.semver.inc()`, `maxSatisfying()`, `minSatisfying()`: the table of
  host functions these patches extended is gone, so the four functions are now entries of the
  `semver` namespace in `SemverObject.bind.ts`, with `capability: "js"` and `returns: b.any`. The
  version of `parse()` and `inc()` and the range of the two searches are declared as strings and
  arrive converted. `release`, `identifier`, `identifierBase` and `versions` stay `b.any`, because
  the functions check them by hand and the tests hold the wording of those errors. One thing a
  caller can see: a string argument is now converted before the other arguments are checked, so
  `maxSatisfying("1.2.3", Symbol())` throws for the symbol and no longer for the first argument.
  Upstream's new test of the shape of `Bun.semver` lists the four functions as well.
- `Bun.CSV`, `Bun.JWT` and `Bun.unescapeHTML()`: their lines in `BunObject.cpp`,
  `BunObject+exports.h` and `BunObject.rs` sat next to lines of `CSRF`, `allocUnsafe`, `unsafe` and
  `which` that upstream rewrote or removed.

One patch merged cleanly and did not compile: response compression for `Bun.serve` named the field
`IntegerRange::always_allow_zero`, which upstream removed with its last user.

After the rebase the test files of these six patches pass, `test/cli/install/semver.test.ts`
included (484 tests; the checkout has the `semver` package now). So do the other files of the
stack that were run because upstream changed code near them: watch mode, `legalComments` and
`globalName` of the bundler, the bytes loader, `eventLoopUtilization()`, `expect.poll()`, `%c`,
`bun serve`, `bun pm sbom`, `Bun.Queue`, `Bun.INI` and the shell. `cargo clippy` is clean for
`bun_runtime` and `bun_semver_jsc`. In `test/internal/source-lints/` the two recursion lints of the
type checker's parser still run out of their 5 seconds in the debug build, as on the days before.

Files: `src/runtime/server/ServerConfig.rs` (`expand_optional_route_params`),
`packages/bun-types/serve.d.ts` (`Serve.ExtractRouteParams`, `Serve.RouteParam`),
`docs/runtime/http/routing.mdx`, `test/js/bun/http/bun-serve-routes.test.ts`,
`test/integration/bun-types/fixture/serve.ts`.

### 2026-10-17: `--filter '[rev]'`, the workspaces changed since a git revision

A monorepo could not run a script only where a branch changed something. `bun --filter '*' test`
runs every workspace, so the CI of a repository with 40 packages runs 40 test suites for a pull
request that touches one. pnpm, Turborepo, Nx and Lerna each have an answer. oven-sh/bun#27943 asks
for one as `bun run --affected`, and its latest comment, from a repository that uses only Bun,
calls it "the one piece we would otherwise adopt Turborepo or Nx for". Today `bun run --affected
test` runs `test` in the current package and says nothing about the flag it dropped. Now:

```sh
# test what this branch changed, and what depends on it
bun --filter '...[origin/main]' test

# build the workspaces with a change in the working tree and what they depend on, in dependency order
bun --filter '[HEAD]...' build

# lint everything that did not change
bun --filter '![origin/main]' lint

# every command that takes --filter takes it
bun outdated --filter '[v1.2.0]'
bun publish --filter '[v1.2.0]'
```

```yaml
# .github/workflows/test.yml, for pull requests
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- uses: oven-sh/setup-bun@v2
- run: bun install --frozen-lockfile
- run: bun run --if-present --filter "...[origin/$BASE]" test
  env:
    BASE: ${{ github.base_ref }}
```

It is pnpm's `[<since>]` selector, next to the `{dir}` and `...` selectors that upstream took from
pnpm in oven-sh/bun#38333. `<rev>` is anything git resolves to a commit. What "changed" means:

- The working tree against the merge base of `<rev>` and `HEAD`. Commits of the branch, staged
  changes and plain edits count. So does a deleted file, and a file that moved counts for the
  workspace it left too (git runs with `--no-renames`, or that one would not be listed). A commit
  that only `<rev>` has does not count, so `[main]` keeps its meaning when `main` gets new commits.
- Untracked files that git does not ignore.
- A file belongs to the deepest workspace that contains it. A `package.json` without a name (the
  `{"type": "module"}` inside a package) is not selected, as it is not by `*`, and leaves its files
  to the workspace around it.
- `...[rev]` adds the dependents, `[rev]...` the dependencies, `^` leaves the changed ones out, `!`
  subtracts, and several patterns unite, as for every other selector.

Why a selector and not the flag of the issue. A design check ran before the code. It compared six
shapes, the reporter's own pull request among them (oven-sh/bun#27944: `--affected`, `--base`,
`--head` and `--list` on `bun run`, written in Zig and closed by the stale sweep after the Rust
rewrite, without a review). It also ran pnpm 12.14.0, Turborepo 2.11.8, Nx 23.3.0 and Lerna 10.1.1
on scratch repositories behind a `git` that logs its arguments. What decided it:

- `workspace_selection::parse()` is the one function that all twelve `--filter` entry points
  reach: `bun run` and its `--parallel` and `--sequential` forms, install, add, remove, update with
  and without names, `update -i`, outdated, prune, publish and `pm licenses`. One arm there gives
  the selector to all of them. A flag on `bun run` reaches two.
- A flag is a row in the table that every `bun <file>` start looks flags up in. The selector adds
  no row. Without `[...]` in a pattern it costs one byte compare in `parse()` and one branch in
  `select()`.
- `--base` and `--head` would become top-level flags of `bun`, and a default base (`main`?
  `origin/main`?) is a guess that is wrong in a fresh CI clone.

The price is a change to the filter grammar, and it is the question for upstream. A filter that is
only a bracket class, such as `--filter '[ab]'`, is a glob over one-letter package names today and
a git revision after this commit. It fails loudly (`git has no commit "ab"`, with a note that says
what brackets mean now) unless the repository has a ref of that name. oven-sh/bun#38333 made the
same cut for a whole-pattern `{...}`. Brackets inside a longer glob (`'pkg-[ab]'`, `'[ab]*'`,
`'[ab][cd]'`) are classes as before, and a test pins that. pnpm also has `{dir}[rev]` and
`name[rev]`. Neither is in this commit: `name[rev]` can never be told from `pkg-[ab]`, and
`{dir}[rev]` would change what `{x}[y]` means a second time, so it is better decided together with
the first cut.

How it is built:

- `changed_since.rs` (new, in `bun_install` next to the selection code) asks git with three
  processes for each distinct `<rev>`. `git rev-parse` with `--is-shallow-repository --show-cdup`
  and `<rev>...HEAD` prints whether the clone is shallow, the way up to the top of the work tree
  and, as its `^` lines, the merge base. `git diff` with `--name-only -z --no-renames` and the
  merge base lists what differs in the working tree. `git ls-files --others --exclude-standard -z`,
  run from the top, lists the untracked files of the whole work tree. The paths are joined onto
  the workspace root, so they compare byte for byte with the workspace directories whatever
  `git rev-parse --show-toplevel` would spell.
- git runs in the workspace root, not in the directory the command was started in. A member can be
  a submodule or hold a vendored clone, and from inside of it another repository would answer.
- The answer is kept for the process. `bun update <glob> --filter` selects twice, and
  `bun update -i` selects again after it has written a `package.json`. Both have to see the same
  workspaces.
- The text between the brackets is checked before any process starts: a leading `-`, `^` or `:`,
  a `..` and an empty revision are errors that repeat the pattern, so no option reaches git. The
  `diff` does not follow the user's `diff.relative`, `diff.autoRefreshIndex` or submodule
  settings, and no pathspec is used, so `GIT_LITERAL_PATHSPECS` changes nothing. A warning of git
  about the revision (a name that is both a tag and a branch) is passed on.
- A missing merge base is an error. pnpm and Nx fall back to `<rev>` itself there, which makes the
  selection depend on the depth of the clone, and these workspaces are what `bun add` and
  `bun publish` then write to. git missing, no repository, an unknown revision and a `HEAD`
  without a commit each have their own message. All of them exit with 1 before anything runs.
- A shallow clone can have a merge base that is the wrong one: an older common ancestor that a
  merged side branch still reaches, while the real one is behind a commit that was cut off. So in
  a shallow clone a merge base counts when it is `<rev>` or `HEAD` itself (an annotated tag is
  the commit it names), or when it is the only one and every commit between it and the two has
  its parents (one more process, `git rev-list --parents`, only in that case). Everything else is
  an error with a note about `git fetch --unshallow`. That refuses clones that would have been
  right: a depth that reaches the point where the branch left is not enough when a side branch
  that was merged later ends in a commit that was cut off, which is what merged pull requests
  look like. The full history always works, and so does `fetch-depth: 2` with `[HEAD^1]` on the
  merge commit that GitHub checks out for a pull request.
- A changed `bun.lock` in the root. For `bun run` it selects every workspace: any of them may
  resolve to other versions, and a pull request that only updates the lockfile must not pass with
  no test run. For the commands that read and write `bun.lock` it is a change of no workspace.
  Otherwise the second `bun add --filter '[main]'` of a branch would write to the root or to every
  `package.json` because the first one changed the lockfile, `bun update --filter '[main]'` would
  rewrite the root's ranges, and `bun publish --filter '[v1.2.0]'` would take the root along.
- A submodule or an untracked nested repository is one path for git. It changes the workspace it
  is, or the workspace it is in, and every workspace inside of it.
- Nothing changed. `bun --filter '[main]' test` on a branch without a change exits with 0, which
  is what a CI step needs, and prints
  `No workspace packages matched the filter "[main]", nothing to run`. A `[rev]` pattern that
  matches nothing is never reported as unmatched, so `bun install` and `bun outdated` stay quiet.
  A name that matches nothing next to it is still an error, and so is a `[rev]` filter when there
  is no workspace to select from (a typo in `"workspaces"`). The commands for which an empty
  selection is documented as an error (add, remove, update, prune, publish, `pm licenses`) still
  exit with 1.
- Upper-case letters in a directory name. `bun run --filter` walked the workspaces through the
  resolver's directory cache and got each name in lower case. On Linux a workspace in
  `packages/Core` made every filtered run fail with `error: FileNotFound`. On macOS and Windows
  the run worked and the directory was spelled `packages/core`, which no path from git matches, so
  a change there would have selected nothing and exited with 0. The walk gets the real name now.
  This is the change of oven-sh/bun#29941, which is open upstream, and the hunk in
  `src/resolver/lib.rs` is its diff unchanged, so it falls out of this patch when that lands. With
  it, a `./path` filter has to spell the directory as the disk does on those two systems.

What it costs those who do not use it, measured with a `git` in front of the real one that logs
each call: no git process on eleven entry points with `--filter a`, three with `--filter '[HEAD]'`,
also for `bun update 'a*' --filter '[HEAD]'`, which selects twice. A test pins both numbers for
`bun run`. The rest is from the code: a `Selector` grows by 16 bytes on the stack, `Selection` by
one `bool`, `select()` by one argument. There is no release build of this commit, so no
instruction counts and no binary size.

The review. Five readers went through the commit before the push, each with one subject (git
semantics, the commands and their selection rules, the Rust, the tests and docs, robustness), and
a second reader tried to refute each finding against the debug build. 39 findings came back and
none was refuted, many of them the same fault seen from two sides. What they changed in this
commit: git ran in the start directory (from a submodule member the selection was empty, with
exit 0); a submodule with workspaces inside selected none of them; a `{"type": "module"}`
`package.json` took the files of its package out of every selection; a typo in `"workspaces"` was
"nothing to run" with exit 0; the wrong merge base in a shallow clone; `diff.ignoreSubmodules`,
`diff.autoRefreshIndex` and `GIT_LITERAL_PATHSPECS` changed the answer; a changed `bun.lock`
selected the root for update and publish; a work tree at `/`; one directory listed by two
`"workspaces"` entries; `[HEAD]` in a repository without a commit blamed a shallow clone; the CI
example pasted `github.base_ref` into the shell line and failed when a changed workspace had no
`test` script. Each fault in the code has a test now, except the work tree at `/`. Three readers
then went through the rework in the same way and found 16 more. One was a wrong answer without
an error: in a shallow clone with two merge bases, the check for missing history passed. One
refused an annotated tag that `HEAD` reaches, because git prints the id of the tag and not of the
commit. Both are fixed and tested. The docs gained `--frozen-lockfile` in the CI example, since an
install that writes `bun.lock` makes the next step run everything. The rest were the note about
shallow clones in a complete one, a Windows detail of a test, sentences in the docs, and the two
cases of `GIT_DIR` and of partial clones that are under "Not done". The full self-review workflow
was not run: it starts with the question whether the change should exist, which the design check
had answered, and asks GitHub a few hundred times on a token that is shared.

Tests. 48 new tests in `test/cli/run/filter-workspace.test.ts` build real repositories: each
relation and combination, staged, deleted, untracked, ignored and moved files, a branch whose
`main` moved on, nested workspaces, a workspace root below the top of the repository, a start
inside another repository, a submodule, a nested repository with workspaces in it, the lockfile
rule, the user's git settings, four shallow clones, the exit code when nothing changed, the error
cases, and the count of git processes. 46 of them fail on the released 1.4.3-canary.1. The two
that pass there are guards: classes inside a longer glob, and the error when there is no workspace
at all. Four more in `test/cli/install/bun-add-filter.test.ts` cover install, add and update
against the local registry, including the second `bun add` after `bun.lock` changed. All four fail
on the released binary. On the debug build: `filter-workspace` (173 pass, 2 Windows-only skips),
`bun-add-filter` (148 pass, 1 skip), the `--filter` tests of `bun-pm-licenses` (7), `bun-prune`
(13) and `bun-update` (43), and `multi-run` (132 with `--timeout 60000`; with the default 5
seconds four tests that never reach the selection ran out of time in the debug build).
`cargo clippy` is clean for `bun_install`, `bun_resolver` and `bun_runtime`.
`bun run rust:check-all x86_64-pc-windows-msvc` passes. The source lints pass with the released
binary (182), as the fork's workflow runs them.

Not done, and not checked:

- `--affected` as a flag, and a way to only list the selection (`--list` in the issue). No
  `--filter` command prints its selection without doing its work, so a CI job matrix still needs a
  script.
- `{dir}[rev]` (above), and a range such as turbo's `[main...HEAD]`: the comparison is always with
  the working tree.
- The lockfile rule is all or nothing. Reading the `bun.lock` of the merge base and selecting only
  the workspaces whose resolved dependencies differ would narrow it. A changed root
  `tsconfig.json` or root `package.json` selects nothing in `bun run`, because nothing says which
  workspaces use them. A changed submodule selects every workspace inside of it, where asking the
  submodule would select fewer.
- A workspace without a name is not selected by a change in it, as it is not by `*`. Under
  `bun add` and `bun remove`, `![rev]` does not take out a root that another pattern named, as
  `!*` does not.
- `bun install --filter '[rev]'` selects after it has resolved, like every filter of install, and
  `--lockfile-only` never selects.
- Windows and macOS were not run. On Windows the three git calls needed a uv loop before
  `bun run --filter` had made its own, and `changed_since.rs` kept one for the process until
  oven-sh/bun#49254 took libuv out: a spawn that captures its output needs no loop there now.
  That code is type-checked for the Windows target and nothing more. If the `git` in
  `PATH` is a `.cmd` file there, the revision reaches `cmd.exe`, as it does for
  `bun test --changed`.
- A workspace whose directory is a symlink to a place outside of its parent is compared by the
  path of the link, and git reports the path of the target.
- In a shallow clone, a first commit between the merge base and the two commits looks like a
  commit that was cut off, and more history is asked for. A real criss-cross merge (two merge
  bases) is refused there too.
- git exports `GIT_DIR` without `GIT_WORK_TREE` to a hook, an alias or `git rebase -x` that runs
  in a linked worktree. If the workspace root is below the top of the repository then, git takes
  the root for the top and every workspace is selected. `unset GIT_DIR` in the hook helps.
- In a partial clone (`--filter=blob:none`), `git diff` may fetch blobs from the remote.
- `git diff` may rewrite `.git/index` when it refreshes it, as it does for `bun lint --changed`.

Rebase notes: this run is the timer fire of 2026-10-13, delivered on the 16th. It started on
upstream 5866b5f13d, where the stack of 54 patches already was, so its own rebase was a no-op.
While it worked, the run of the entry above rebased the stack onto upstream b28212a12c (seven
commits later, with a WebKit upgrade and oven-sh/bun#45450) and pushed. This run found that push
when it fetched before its own. It took that stack as it is and put this commit on top. None of
the seven upstream commits touches a file of this patch, and the commit applied without a conflict
outside of this file. It was built again on that base, and the test files named above pass there
with the same counts, as do the source lints, `cargo clippy` and the check for the Windows target.
Upstream has six commits more since (7f3bc6a5e0). The stack is not on them.

Files: `src/install/PackageManager/changed_since.rs` (new),
`src/install/PackageManager/workspace_selection.rs`, `src/install/PackageManager.rs`,
`src/install/PackageManager/add_remove_with_filter.rs`, `src/runtime/cli/filter_arg.rs`,
`src/resolver/lib.rs` (the hunk of oven-sh/bun#29941), `docs/pm/filter.mdx`,
`docs/runtime/index.mdx`, `test/cli/run/filter-workspace.test.ts`,
`test/cli/install/bun-add-filter.test.ts`.

### 2026-10-17: `node:sea`, on top of `bun build --compile`

`node:sea` is the Node.js API of a single executable application: `isSea()` says whether the
program runs as one, and `getAsset()` and its siblings read the files that were packed into it. It
was the one `node:` module that the compatibility page still marked "Not implemented", and it did
not resolve at all, so `import "node:sea"` threw `No such built-in module: node:sea`.
oven-sh/bun#39728 lists it, and a comment there describes the effect: code that imports the module
statically, only to ask `isSea()`, cannot load on Bun. Bun has what the module describes, under
another name: an executable made by `bun build --compile`, with files embedded in it. The module
now exists and answers from that.

```sh
bun build --compile ./cli.ts --asset ./config.json --asset ./templates --outfile mycli
```

```ts
import sea from "node:sea";

if (sea.isSea()) {
  sea.getAssetKeys(); // ["config.json", "templates/page.html"]
  const config = JSON.parse(sea.getAsset("config.json", "utf8"));
  const bytes = sea.getAsset("templates/page.html"); // an ArrayBuffer, a copy
  const page = sea.getAssetAsBlob("templates/page.html"); // a Blob of the bytes in the executable
} else {
  // under `bun run`: the files are on disk
}
```

What it does:

- `isSea()` is `true` in a compiled executable and `false` under `bun run`, the answer that
  `Bun.isStandaloneExecutable` gives.
- An asset is an embedded file, and its key is the name `Bun.embeddedFiles` has for it. A file
  passed to `--asset` is named after its last path component (`config.json`), and a file inside a
  directory passed to `--asset` after that directory and its path inside it
  (`templates/page.html`). A file imported with `with { type: "file" }` is renamed by
  `--asset-naming`, so by default its key carries a content hash, and is the `basename()` of the
  path that the import returns.
- `getAsset(key)` returns a copy in an `ArrayBuffer`, `getAsset(key, encoding)` a string from a
  `TextDecoder`, `getAssetAsBlob(key, options)` a `Blob`, and `getAssetKeys()` the keys in the
  order of `Bun.embeddedFiles`.
- Outside of an executable everything but `isSea()` throws
  `ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION`, and a key without an asset throws
  `ERR_SINGLE_EXECUTABLE_APPLICATION_ASSET_NOT_FOUND`. The codes, the messages, the order of the
  checks (the encoding, the key, then whether this is an executable) and the `length` of each
  function were compared with Node.js 26.3.0. The bundled source code is not an asset, which is
  the rule of `Bun.embeddedFiles`.
- The module resolves with the `node:` prefix only, as in Node.js (`sea` is a package on npm),
  and is in `module.builtinModules`.

Where it differs from Node.js:

- There is no `sea-config.json`. What is embedded, and under which name, is what
  `bun build --compile` was told.
- `getRawAsset()` returns a copy. In Node.js it returns the memory of the executable, and its
  documentation warns that a write to it is likely to crash the process. A copy cannot.
- `getAssetAsBlob()` does not copy: the `Blob` shares the bytes in the executable, as the ones in
  `Bun.embeddedFiles` do. Without `options.type` it has the type of the file extension, where
  Node.js has `""`. With one it is `new Blob([blob], options)`, which shares the bytes of a single
  `Blob` part.

How it is built. `src/js/node/sea.ts` is `lib/sea.js` of Node.js. Under it are four functions
declared in `node_sea.bind.ts`, for the bindings generator that `node:os` uses, with their bodies
in `node_sea.rs`. They read the module graph of the executable and not `Bun.embeddedFiles`, which
is an ordinary array that a program can sort, empty or replace. A key is one hash lookup of its
exact bytes, then the rule that keeps source code out of `Bun.embeddedFiles`. The rest is
registration:
`HardcodedModule.rs` (prefix only), the two lists behind `isBuiltin()` and `builtinModules`, and
two error codes. A program that does not import the module runs nothing of it. There is no
release build of this commit, so no binary size.

Tests: `test/js/node/sea/sea.test.ts`, four tests. Three run in the test process: the module is a
builtin under its prefix only, `isSea()` is `false` and the other functions throw, and the
argument checks come first. The fourth compiles an executable with an `--asset` file, an
`--asset` directory and a `type: "file"` import, and compares one JSON document that the
executable prints: the keys, the text, the bytes, a Latin-1 decoding, that writing to a copy does
not reach the next read, the `Blob` with and without a type, an empty file, the errors, and that
the entry point, which is embedded too, is not an asset. All four fail on the released
1.4.3-canary.1, where the import does not resolve. `module-graph-isolation.test.ts` classifies
every builtin module, and lists `node:sea` as the host's, like `Bun.embeddedFiles`.
`node-module-module.test.js` counts `builtinModules`, 77 now.

The review. Two readers went through the work before the commit, one through this module and one
through the two parsers that the rebase ported (below). In this module they found: the test that
counts `builtinModules`; a lookup that normalized the key as a path, which on Windows panics for
a key longer than a path buffer (it is an exact lookup now); an empty asset that lost the `type`
it was asked for, because `Blob.slice()` returns a new empty blob for a size of zero (the `Blob`
constructor is used now); an assertion that could not fail, because it asked for `index.js` and
the entry point is embedded under the name of the executable; and a sentence of the docs about
how `--asset` names a file. The design review and the self-review workflows were not run: both
ask GitHub a few hundred times, and the search API of the shared token was already refusing
requests today.

Not done, and not checked:

- Reading a `sea-config.json`. Its `assets` map (key to path) could feed the embedding, so that a
  Node.js project compiles without naming its assets a second time.
- A `getRawAsset()` without the copy, and `""` as the default type of `getAssetAsBlob()`.
- The tests of Node.js for this module
  (`test/sequential/test-single-executable-application-*.js`) inject a blob into a `node` binary
  with postject. They were not ported.
- Windows and macOS were not run. Nothing in the Rust is specific to a platform, and the bundler
  writes the keys of `--asset` files with `/` on Windows.
- Found on the way and reported, not fixed here: in Bun `new Blob([blob])` with a single part
  keeps the type, the name and the `File`-ness of that part, and `file.slice()` returns a `File`.
  That is why `getAssetAsBlob()` does not build its result with the `Blob` constructor.

Rebase notes: 56 patches onto oven-sh/bun 017b2439a7, 15 commits after the last base. Two of the
15 rewrote code that the stack stands on. oven-sh/bun#45590 declares thirty-five `Bun.*` functions
with the bindings generator and removes the argument helper that `Bun.TOML.parse` and its
siblings shared. oven-sh/bun#45304 rewrites the `Bun.sql` client and much of `bun:sqlite`. Eight
patches stopped the rebase. One is dropped (see [Dropped](#dropped)), seven are resolved:

- `Bun.INI.parse()` and `Bun.CSV` used the removed helper. Both are declared in a `.bind.ts` file
  now, like the five formats next to them, and the error for a missing document is the
  generator's (`input must be a string, ArrayBuffer, ArrayBufferView or Blob`).
  `Bun.CSV.parse()` reads its options before it looks at the bytes and defines its rows where it
  pushed them, so nothing runs JavaScript while the bytes of a buffer are borrowed. Before, an
  options getter did. On the ASAN build, a getter that detaches or shrinks the buffer now gives an
  empty parse, and setters on `Object.prototype` and `Array.prototype` are not called.
- Query logging for `Bun.SQL` hooked two `handle.run()` calls of a file that no longer has them.
  It is ported to the one `runOn()` of the new client, and the option is parsed in
  `internal/sql/options.ts`. Its 22 tests pass against SQLite, PostgreSQL and MariaDB. Two of
  them started seven and four debug processes at a time, and seventeen such processes now take 5
  seconds here (the debug binary grew from 0.8 to 1.2 GB), so those two check the parsed option in
  the test process and start one process each.
- `EventSource`, `Bun.JWT`, `Bun.Queue` and `Bun.msgpack` had changed lines next to theirs
  (`undici.js`, the property table and a deleted function in `BunObject.cpp`).

Running the tests of the stack on the new base, and the second reader, found three faults that
are older than this rebase. Each is fixed in the commit it belongs to:

- `Bun.unescapeHTML` (2026-10-15) was missing from the list in
  `module-graph-isolation.test.ts` that classifies every property of `Bun`, so that test failed.
- `Bun.CSV.parse("a", { header: new Array(2 ** 32 - 1) })`, and `columns` of `stringify()`,
  reserved memory for the length of the array and aborted on a 96 GB allocation. They throw the
  `TypeError` for the first element now, with a test.
- `Bun.INI.parse()` read a `SharedArrayBuffer` in place while the parsed values point into the
  input. A writer on another thread could make the parser panic. The bytes of a shared buffer are
  copied now, as `Bun.TOML.parse()` does.

Seen and not fixed: `Bun.CSV.stringify()` writes a record whose only field is empty as an empty
line, which `parse()` skips by default, so such a row does not come back.

On the new base, with the debug build: `ini` (72), `csv` (54), `sql-debug` (22), `eventsource`
(16), `jwt` (87), `queue` (50), `msgpack` (228), `escapeHTML` (21), `storage` (36),
`wpt-webstorage` (22), `bun-write` (117), `bun-serve-compress` (22), `bun-serve-routes` (73),
`expect-poll` (16), `console-log` (13), `bytes-loader` (6), `s3-metadata` (38), `locks` (36),
`perf_hooks` (16), `static-server` (9), the shell builtins `head`, `tail`, `wc`, `sort` and `uniq`,
`kill` (34), `parse` (32), `bunshell` (599), `import-meta-glob` (36 and 16), `test-last-failed`
(8), `archive` (140), `semver` (484), `bun-pm-sbom` (22), `bun-build-watch` (36),
`filter-workspace` (173), `proxy` (147), `coverage` (65), `bundler_comments` (76), `bundler_iife`
(59), `bundler_loader` (70) and `node-module-module` (73) pass. Three files have failures that are
not the stack's: `glob/scan` (215 pass, 6 tests that walk the whole checkout run into their 30
second limit), `snapshot` (75 pass, 1 upstream test that expects colors in an error message) and
`module-graph-isolation` (338 pass; 74 tests that each start a debug process ran into the 5
second limit while another test file ran next to them, and the two that classify `Bun` and the
builtin modules pass with the fix above). The MariaDB of this container refuses `root` over TCP,
so the MySQL tests of `sql-debug` ran after its local account was changed. The install tests
were not run. The source lints pass with the released binary (182), as the fork's workflow runs
them, the bun-types test passes (23), and `bun run rust:check-all x86_64-pc-windows-msvc` passes.

Files: `src/js/node/sea.ts` (new), `src/runtime/node/node_sea.bind.ts` (new),
`src/runtime/node/node_sea.rs` (new), `src/runtime/node.rs`,
`src/resolve_builtins/HardcodedModule.rs`, `src/jsc/bindings/isBuiltinModule.cpp`,
`src/jsc/modules/NodeModuleModule.cpp`, `src/jsc/bindings/ErrorCode.ts`, `src/js/builtins.d.ts`,
`docs/bundler/executables.mdx`, `docs/runtime/nodejs-compat.mdx`,
`test/js/node/sea/sea.test.ts` (new), `test/js/node/module/node-module-module.test.js`,
`test/js/bun/module-graph/module-graph-isolation.test.ts`.

### 2026-10-18: `jsr:` dependencies

[JSR](https://jsr.io) is the registry of `@std/*`, Hono, Oak and a growing part of the TypeScript
world. pnpm (10.9), Yarn (4.9), vlt and Deno install from it with a `jsr:` specifier in
`package.json`. bun read the same specifier the way it reads `git@github.com:user/repo`, as a git
remote in scp form:

```
$ bun install          # "@std/path": "jsr:^1.0.0"
fatal: unable to access 'https://jsr/^1.0.0/': Could not resolve host: jsr
ssh: Could not resolve hostname jsr: Name or service not known
error: "git clone" for "@std/path" failed
```

so a project that someone set up with pnpm or Yarn and a JSR package did not install, and
`bun add jsr:@std/path` ended the same way. What did work is what JSR's own page says to do for
bun: `bunx jsr add`, which writes the npm alias by hand (`"@std/path": "npm:@jsr/std__path@^1.0.0"`)
and a scope into `bunfig.toml`. Now:

```sh
bun add jsr:@std/path              # "@std/path": "jsr:^1.1.0"
bun add jsr:@std/path@~1.0.0       # "@std/path": "jsr:~1.0.0"
bun add std-path@jsr:@std/path     # "std-path": "jsr:@std/path@^1.1.0", under another name
bun info jsr:@std/path versions
```

```json
{
  "dependencies": {
    "@std/path": "jsr:^1.0.0",
    "hono": "jsr:@hono/hono@^4"
  }
}
```

JSR serves every package to npm clients as `@jsr/<scope>__<name>` from a registry of its own,
`https://npm.jsr.io`. So `jsr:` is a short way to write an `npm:` alias in the `@jsr` scope, and
that is all the package manager makes of it: `jsr:^1.0.0` for `@std/path` is
`npm:@jsr/std__path@^1.0.0`. `jsr:<version>` takes the package from the name of the dependency,
`jsr:@scope/name[@version]` names it, and the version is a version, a range or a dist-tag. A name
without a scope, a name that is none, and a "version" that is a path, a URL or another protocol are
errors that point at the specifier in `package.json`. They are no longer a `git clone`.
`jsr:owner/repo.git`, which cannot be a JSR specifier, stays what it was: a git remote on a host
that is named `jsr`.

What follows from "it is the alias":

- `bun install` takes `jsr:` in every dependency group, in workspace members, in catalogs, as the
  value of an override and in its key (`"@std/path@jsr:^1": "jsr:1.0.8"`), in `packageExtensions`,
  and in the dependencies of another package, from the registry or in a folder (`npm publish`
  publishes the specifier as it is written, so such packages exist). Both linkers,
  `--frozen-lockfile`, and the runtime's auto-install (`bun index.ts` without a `node_modules`)
  work.
- `bun add` writes `jsr:` with the range it would write for any package, `bun update` and
  `bun update --latest` move the range and keep the spelling (also in a catalog),
  `bun add --catalog jsr:...` puts the specifier into the catalog or takes the entry that is
  there, and `bun remove`, `bun info` and `bun pm diff` take `jsr:@scope/name`.
- `bun pm pack` and `bun publish` write the alias into the `package.json` they publish, because
  npm and every older client cannot read `jsr:`. `bun pm diff` compares a folder against a tarball
  or a published version in that form, and two folders as they are written.
- `bun.lock` has the alias, next to the package it resolves to:

  ```jsonc
  "dependencies": { "@std/path": "npm:@jsr/std__path@^1.0.0" },
  // ...
  "@std/path": ["@jsr/std__path@1.1.0", "https://npm.jsr.io/~/11/@jsr/std__path/1.1.0.tgz", { ... }, "sha512-..."],
  ```

- While the default registry is npm's and the `@jsr` scope has no entry, the scope is fetched from
  `https://npm.jsr.io`, as in pnpm and Yarn. That also makes `npm:@jsr/...` aliases work with no
  configuration, which is what `bunx jsr add` needed its `bunfig.toml` entry for. An entry for the
  scope in `bunfig.toml` or `.npmrc` replaces it. With any other default registry nothing changes:
  `@jsr/*` is fetched from that registry like every other scope, and a project there that wants
  JSR says so (`@jsr:registry=...`).

The reference was pnpm 10.18.3, run against the same stand-in for npm.jsr.io that the tests use
(npm.jsr.io itself cannot be reached from the machine this was built on, so nothing here was run
against the real registry). For the same `package.json` the two install the same versions, and
these agree to the letter:

- what `add` writes for `jsr:@std/path`, `jsr:@std/path@1.0.0`, `name@jsr:@std/path` and
  `--save-exact`
- what `update` and `update --latest` leave behind (`jsr:^1.0.0` to `jsr:^1.1.0`,
  `jsr:@std/path@~1.0.0` to `jsr:@std/path@~1.0.8`, a pinned `jsr:1.0.0` untouched without
  `--latest`)
- what `pack` publishes (`npm:@jsr/std__path@^1.0.0`, `npm:@jsr/std__internal` for a specifier
  without a version, `npm:@jsr/std__internal@latest`)
- the two errors for a name without a scope

Two differences are bun's conventions for every package and stay: `bun add name@~1.0.0` keeps the
range as typed where pnpm writes `~1.0.8`, and bun accepts an alias as a peer dependency where
pnpm refuses it. Two more are choices, under "Not done": the registry of the scope when the
default registry is not npm's, and what another package gets that depends on the same name.

How it is built:

- One function, `jsr::stored(name, literal)`, turns a specifier into its alias, and it runs where
  a specifier is read: `package.json` (`Package::parse_with_json`, both the pass that sizes the
  string buffer and the one that fills it), a registry manifest (`Package::from_npm` and the
  look-ahead that asks for the manifests of its dependencies), a catalog, `overrides` and
  `packageExtensions`, `bun.lock`, `pnpm-lock.yaml`, the command line, and the two readers of
  `package.json` that the resolver has for auto-install. After that a `Dependency` holds the
  alias and nothing else, so the resolver, both linkers, hoisting, dedupe, prune, the audit and
  everything else that asks "is this an alias" or looks for `npm:` at the front of a literal
  (some forty places) did not change. The other way around, keeping `jsr:^1.0.0` as the literal
  of the dependency, does not work without a new lockfile format: the name of an aliased package
  is a slice of the buffer the literal is in, `@jsr/std__path` is not a slice of `jsr:^1.0.0`,
  and a lockfile is parsed again from that buffer every time it is loaded or cleaned. The mapping
  is in `bun_install_types`, the crate that the package manager and the resolver share.
- `Tag::infer` has an arm for `jsr:` (a range or a dist-tag, never git), and `parse_with_tag`
  refuses a `jsr:` literal that was not turned into its alias first, so a reader of specifiers
  that this patch missed gets "invalid" and not a clone.
- The edits of `package.json` work on text, and their helper that splits `npm:name@range` now
  also splits `jsr:name@range` and `jsr:range`, which is what keeps the spelling in `bun update`,
  in the form the entry is written in. `bun add jsr:...` is an ordinary request for the alias
  with a flag, and the flag turns the literal back when it is written. Without a version it asks
  for `latest` like `bun add <name>` does: a bare `name@npm:other` does not, it keeps what the
  lockfile has. `bun update jsr:@scope/name` is `bun update @scope/name`.
- `bun pm pack` has a third substitution next to `workspace:` and `catalog:`. Unlike those it
  needs no other `package.json`, so a package with only `jsr:` dependencies does not start to
  read the workspace.
- The registry of the scope is not an entry in the map of scopes. `scope_for_package_name`
  answers with it when the map has no `@jsr` and the default registry is npm's at that moment,
  and makes it when it is first asked. So `--registry`, `publishConfig.registry` and whatever else
  replaces the default registry need no code of their own, no credential of another registry is
  near it, and a process that never looks up an `@jsr` package makes nothing.

The review. Five readers went through the first version, each with the debug build, a stand-in
registry and pnpm: the grammar, the lockfile, the commands that edit `package.json`, the registry
and the other commands, and the tests and docs. They reproduced ten bugs, and two of them changed
the design:

- `bun.lock` kept the specifier as it was written in that version (`"@std/path": "jsr:^1.0.0"`).
  The text came from a list for the whole process that `stored` filled, keyed by the name of the
  dependency and the alias. Rows got the spelling of other rows (two workspaces that spell one
  dependency in two ways, a package of the registry that declares it), and the file depended on
  the order in which things were read: `bun install --force` right after `bun install` rewrote
  it. The list is gone and `bun.lock` has the alias, which is one text for one dependency. What
  that costs is in "Not done".
- The `@jsr` scope had its registry whatever the default registry was, as in pnpm. A project with
  a mirror as its default registry and `@jsr/*` tarballs pinned there in `bun.lock` then asked
  the mirror for them without the mirror's credentials and got a 401, with no `jsr:` anywhere in
  it. A patch must not break a project that does not use it, so the default now stands only in
  place of npm's own registry, which has no `@jsr` packages. An upstream test of the Yarn
  migration that the first version had to change passes again unchanged.
- `bun update <name>` wrote `^<resolved>` over a range that `bun update` keeps (`jsr:1.x`,
  `jsr:>=1.0.0 <2.0.0`, `jsr:*`) and re-spelled `jsr:@scope/name@range` in the short form.
- `bun update jsr:@scope/name` and `bun add --catalog jsr:@scope/name` read the missing version as
  the tag `latest`: the first wrote `jsr:latest`, the second replaced the entry of the catalog
  and moved every workspace that uses it.
- A `jsr:` dependency of a registry package made the look-ahead ask the default registry for the
  name of the dependency (`@std/path`), a package that has nothing to do with it. Auto-install
  did worse for a package in `node_modules`: it installed that other package.
- The loader of `bun.lock` refused a whole lockfile for one `jsr:` row that names no package,
  where the reader of a manifest skips it.
- `bun pm diff` of two folders rewrote `jsr:` on both sides, so a real difference did not show.
- Smaller: a version with an `@` in it was accepted, whitespace was trimmed in some positions
  only, `bun add git@jsr:owner/repo.git` was an error, an import of a dependency of the project
  with an invalid `jsr:` specifier installed `<name>@latest` from the default registry (it is an
  error now, and nothing is requested), a registry package's invalid `jsr:` dependency was
  skipped without a word (it is a warning now), `bun pm diff` did not take `jsr:` specs, and the
  docs said three things that the binary did not do.

A second pass, three readers on the reworked commit, reproduced five more, all in corners, and
all fixed:

- `bun add jsr:@scope/name` without a version took any catalog entry under that name as its
  answer, also an entry for a package of another registry, which was then installed. It takes an
  entry, or a range that the `package.json` already has, only where that is the same JSR package.
- An override value `$name` took the alias of the dependency it refers to, so a `jsr:1.0.0` that
  was written for one package pinned another to that package. `$name` is the specifier as it is
  written, read under the name that the rule is for, as in pnpm.
- An entry for the `@jsr` scope with a token and no address was moved to npm.jsr.io, which the
  first pass had asked for. With a mirror in the config files and `--registry` for npm's, that
  sent the mirror's token to npm.jsr.io. Such an entry is at the default registry again, like
  every scope's, and the registry of the scope became the lookup that is described above.
- That lookup also repairs `bun publish` of a package named `@jsr/...`, which ignored
  `publishConfig.registry` while the scope was an entry.
- One `jsr:` dependency without a scope in the root `package.json`, imported by nothing, made the
  runtime's auto-install drop the catalogs, workspaces and overrides of the project without a
  word, because the root was read as for an install and the error was swallowed.

The two passes above are the review that this commit had. No wider design review gave a result.

Found on the way, upstream's, and reported instead of fixed here:
`bun update -r --latest '<pattern>'` moves `bun.lock` for an `npm:` alias and leaves
`package.json`, so the next frozen install fails, and `bun update -i` links an alias to the
npmjs.org page of its key.

Cost for a project without `jsr:`: a four byte comparison per specifier that is read (twice for
the dependencies of a registry package, which are sized and then copied), one per npm dependency
that is parsed and per override, one more arm in a `match` on the first byte, and a comparison of
the scope name when a scoped package has no entry for its scope. No allocation, no request and
no file read. There is no release build of this commit, so no binary size.

Not done:

- An older bun and a `bun.lock` that this one wrote. Released bun reads `jsr:` in `package.json`
  as git, so its frozen install refuses a lockfile with the alias. That only matters for projects
  that released bun could install at all, and there is one kind: when it migrates a
  `pnpm-lock.yaml` with JSR packages it copies `jsr:^1.0.0` into `bun.lock`, reads it as git from
  then on, and never asks git, because the package is pinned. This bun reads such a lockfile and
  leaves it byte for byte while nothing changes, so both versions install from it. The first
  `bun add` or `bun update` writes the aliases, and from then on the project needs this bun.
- A mirror as the default registry that does not serve `@jsr/*`: `jsr:` needs an entry for the
  scope there, where pnpm and Yarn go to npm.jsr.io on their own.
- A plain override key does not reach a `jsr:` dependency (`"@std/path": "jsr:1.0.8"`), because
  no plain key overrides an alias. The key has to say `@std/path@jsr:^1`.
- A plain dependency of another package on the same name follows the `jsr:` entry of the project
  when the JSR version is in its range, as it follows an `npm:` alias. pnpm installs npm's
  package next to the JSR one. For a package that is published to both registries that is one
  copy and not two. For two unrelated packages with one name it is the wrong one.
- A `jsr:` dependency that is written with a dist-tag (`jsr:canary`) is not reached by a
  `name@jsr:` override key, like an `npm:` alias with a tag. `@jsr/<scope>__<name>` as the key
  reaches it.
- `bun update jsr:@scope/name` and `bun remove jsr:@scope/name` go by the name `@scope/name` in
  `package.json`. The package under another name is updated with that name or with
  `bun update @jsr/<scope>__<name>`.
- A registry package with a `jsr:` dependency that names no JSR package installs without that
  dependency, with a warning. If its code imports the name and the runtime auto-installs, the
  import still gets `<name>@latest` of the default registry, because the lockfile no longer knows
  that the name was declared. For the project's own `package.json` and for a package that is
  only in `node_modules` the import is an error.
- `http://registry.npmjs.org` is not npm's registry for the rule above. Only the https address is.
- `jsr:` descriptors in a Yarn `yarn.lock`. A `pnpm-lock.yaml` with them migrates (the test is
  pnpm's real output for three dependencies).
- A `bun.lockb` that an older bun wrote with a `jsr:` literal still holds it as git. The next
  install that is not frozen resolves it again.
- `bun why`, `bun outdated`, the frozen-lockfile error and the line `bun add` prints show the
  alias (`@std/path@npm:@jsr/std__path`).
- Importing `jsr:@std/path` in code, which is Deno's other use of the word, is a different
  feature.
- Windows and macOS were not run. Nothing in the change is specific to a platform.

Tests: `test/cli/install/jsr.test.ts`, 92 tests against one local server that is both registries
(`/<project>/npm/` is the default registry of a project and `/<project>/jsr/` the one of its
`@jsr` scope, with the tarballs where npm.jsr.io has them), so a test can say which registry was
asked for what. The default registry has a package of its own under the name `@std/path`, and no
`jsr:` dependency may get it. Every project has a token for its default registry, and a request
to the other registry that carries it fails the list of requests that the test expects. Ten tests
watch where an install goes when the scope is not configured, through a proxy that refuses every
connection and records the `CONNECT` lines. Where a credential goes needs a proxy that ends TLS,
which the tests do not have. That was checked by hand with such a proxy: 20 arrangements of
tokens and registries, and 35 projects without `jsr:` against released bun, which differ only in
`@jsr/*` going to npm.jsr.io in the 14 that have npm's registry and no entry for the scope. All
92 fail on the released 1.4.3-canary.1.

Rebase notes: 56 patches onto oven-sh/bun 4354b80d7b, 20 commits after the last base. The feature
took two days and upstream moved under it, so this was two rebases: onto bc1030a97b, where six
patches stopped, and then onto 4354b80d7b, where all applied as they were. The next one will
not be clean: oven-sh/bun#45828 landed while the last tests ran, it changes the entry points of
`run_command.rs` again, and `bun serve` conflicts with it. The six patches:

- `bun serve`: `bun bake` (oven-sh/bun#45682) replaced the entry point for HTML files with a list
  of builtin entry points. The static server is one more of them (`MainEntryPoint`,
  `BuiltinEntryPoint`, `BootMain` in `run_command.rs`), and its arm moved from
  `HTMLEntryPoint.cpp`, which is gone, to `BuiltinEntryPoint.cpp`.
- `--watch-path`: its two fields sit next to the new ones in `context.rs` and `Arguments.rs`, and
  the watcher starts before the new check for type errors in `run_command.rs`.
- Query logging for `Bun.SQL`: oven-sh/bun#45711 changed `dispatchToPool()` in `sql.ts`, and the
  hook is written for the new function.
- `Bun.INI`, `Bun.CSV` and `Bun.Queue`: their rows in `BunObject.cpp`, next to the rows that
  oven-sh/bun#45851 moved to the bindings generator.

On the new base, with the debug build: `jsr` (92) and these files of the package manager pass:
`bun-install` (803), `npmrc` (606), `bun-install-registry` (493), `bun-lock` (386), `bun-pack`
(349), `bun-update-transitive` (323), `run-autoinstall` (303), `bun-publish` (295),
`bun-workspaces` (290), `nested-overrides` (283), `isolated-install` (283), `bun-audit` (257),
`bun-add` (221), `frozen-lockfile-pruned` (184), `bun-update` (175), `bunx` (174),
`bun-update-lockfile-sync` (172), `pnpm-lock-v9` (168), `hoist` (160), `bun-pm` (155),
`bun-add-catalog` (153), `catalogs` (150), `bun-add-filter` (148), `config-precedence` (141),
`yarn-berry` (116), `bun-pm-why` (116), `migrate` (108), `frozen-lockfile-outdated` (107),
`overrides` (93), `frozen-lockfile-workspace-names` (91), `bun-dedupe` (82), `bun-info` (75),
`bun-pm-diff` (74), `yarn-lock-migration` (69), `bun-link` (57),
`bun-install-package-extensions` (43), `bun-remove` (37), `frozen-lockfile-member-pins` (27),
`bun-pm-sbom` (22), `pnpm-lock-migration` (18), `pnpm-migration` (14) and `pnpm-comprehensive`
(5). So do the tests of the patches that the rebase touched: `filter-workspace` (176), `watch`
(27), `static-server` (9), `ini` (72), `csv` (54), `queue` (50), `jwt` (87) and `msgpack` (228).
`sql-debug` passes for SQLite and PostgreSQL (19) and fails its three MySQL tests, because the
MariaDB of this container refuses `root` over TCP. The tests ran with `--timeout 120000`, which
is less than the CI runner gives a debug build: a test that runs a few installs in a row takes
more than the 5 seconds that `bun test` allows by default. The source lints pass with the debug
build (182). The fixes of the second review pass came after this run. `jsr`, the source lints
and the 22 files that those fixes can reach ran again after them, with the same counts:
`bun-install`, `npmrc`, `bun-install-registry`, `bun-lock`, `bun-pack`, `run-autoinstall`,
`bun-publish`, `bun-workspaces`, `nested-overrides`, `bun-add`, `bun-update`, `bunx`,
`pnpm-lock-v9`, `bun-add-catalog`, `catalogs`, `bun-add-filter`, `config-precedence`,
`yarn-berry`, `overrides`, `bun-info`, `bun-pm-diff` and `bun-install-package-extensions`. The
other files in the list ran on the build before those fixes. The other test files of the stack
were not run on this base.

Files: `src/install_types/jsr.rs` (new), `src/install_types/lib.rs`, `src/install/lib.rs`,
`src/install/dependency.rs`, `src/install/lockfile/Package.rs`,
`src/install/lockfile/CatalogMap.rs`, `src/install/lockfile/OverrideMap.rs`,
`src/install/lockfile/override_selector.rs`, `src/install/lockfile/package_extensions.rs`,
`src/install/lockfile/bun.lock.rs`, `src/install/pnpm.rs`,
`src/install/PackageManager/PackageManagerOptions.rs`,
`src/install/PackageManager/PackageManagerEnqueue.rs`,
`src/install/PackageManager/UpdateRequest.rs`,
`src/install/PackageManager/PackageJSONEditor.rs`, `src/install/PackageManager/add_catalog.rs`,
`src/resolver/package_json.rs`, `src/resolver/resolver.rs`, `src/runtime/cli/pack_command.rs`,
`src/runtime/cli/pm_diff_command.rs`, `src/runtime/cli/pm_view_command.rs`,
`docs/pm/cli/add.mdx`, `docs/pm/cli/install.mdx`, `docs/pm/cli/pm.mdx`,
`docs/pm/cli/publish.mdx`, `docs/pm/overrides.mdx`, `docs/pm/scopes-registries.mdx`,
`test/cli/install/jsr.test.ts` (new).

### 2026-10-20: `redis.multi()`, transactions for `Bun.redis`

`docs/runtime/redis.mdx` ended with one item under "Limitations we plan to address in future
versions": "Transactions (MULTI/EXEC) require raw commands". Raw commands are not only clumsy. A
client has one connection, and every command of every task that uses the client goes into the same
queue, so a command that another request handler sends between `send("MULTI")` and `send("EXEC")`
becomes part of the transaction. On Bun 1.4.3:

```ts
async function transfer() {
  await redis.send("MULTI", []);
  await redis.send("INCRBY", ["a", "10"]);
  await redis.send("INCRBY", ["b", "-10"]);
  return await redis.send("EXEC", []);
}
const [exec, got] = await Promise.all([transfer(), redis.get("a")]);
// exec: [null, 10, -10]   the GET ran inside the transaction
// got:  "QUEUED"          and its promise got the reply for a queued command
```

The typed methods are lost on that path too: nothing checks the arguments, `exists()` gives `1`
and there is no way to ask for a `Buffer`. Now:

```ts
import { redis } from "bun";

const replies = await redis
  .multi()
  .decrby("account:1", 10)
  .incrby("account:2", 10)
  .exec();
// [90, 110]

const [stored, created, found, fields, bytes] = (await redis
  .multi()
  .set("greeting", "hello") // "OK"
  .hset("user:1", { name: "Ana", plan: "pro" }) // 2
  .exists("user:1") // true, as outside a transaction
  .hgetall("user:1") // { name: "Ana", plan: "pro" }
  .getBuffer("greeting") // <Buffer 68 65 6c 6c 6f>
  .exec())!;
```

`multi()` returns a transaction. It has the command methods of the client, all of them, with the
same argument checks at the call. Each one keeps its command and returns the transaction, and the
client sends nothing before `exec()`. `exec()` sends `MULTI`, the commands and `EXEC` as one unit
and resolves with one reply per command, each converted as its method converts it outside a
transaction. In TypeScript the result of one chain is a tuple of those types. In the script above,
`transfer()` written with `multi()` gives `[10, -10]` and the `get()` gives its value.

What `exec()` does in the other cases:

- `null`: a key that was watched on the connection changed, and the server ran nothing.
- The server refused a command when it was queued (unknown command, wrong number of arguments).
  Nothing ran. `exec()` rejects with the error of the first refused command, not with `EXECABORT`.
- A command failed when the transaction ran (`WRONGTYPE`). Redis does not roll back, so the other
  commands took effect. `exec()` rejects with the error of the first failed command, which also has
  `replies` (every reply, with an error in each failed place) and `errorIndexes`. That is the shape
  of node-redis 5; ioredis resolves with `[error, value]` pairs.
- The server refused `MULTI` (an ACL rule, or a raw `MULTI` open on the connection): `exec()`
  rejects with that error, without `replies`.
- `EXEC` answered with another number of replies than the transaction has commands:
  `ERR_REDIS_INVALID_RESPONSE`, before anything is converted.
- The connection ended with the transaction in flight: `ERR_REDIS_CONNECTION_CLOSED` or
  `ERR_REDIS_IDLE_TIMEOUT`, like any command in flight. All of it ran or none of it.

A transaction is sent once: after `exec()`, that method and the command methods throw. `multi()`
takes no argument, so the array form of ioredis throws where it would have sent an empty
transaction.

Where it lives was decided before any code was written, by a design review that put six designs
next to each other: a docs-only recipe, one host function that takes an array of raw commands, a
callback like `sql.begin()`, a hidden second connection per client, guards that make the raw
`MULTI` safe, and the one built here. The reasons for it:

- One funnel in. Every command method ends in `JSValkeyClient::send`. A transaction is an object of
  the same class over a client that never connects, and `send` keeps the serialized command and its
  reply conversion instead of dialing. So the 200 methods are not written, declared or generated a
  second time: the transaction runs the client's own. The check sits in the branch `send` already
  had for "never connected", which a connected client does not take.
- One queue entry out. `exec()` hands `MULTI`, the commands and `EXEC` to the client as one entry,
  through the same admission as a command (`enqueue` now takes a command or such a unit). The flush
  moves an entry to the socket whole, and a lost connection rejects the entries in flight and keeps
  the waiting ones. So the two properties that matter need no code of their own: no other command
  of the client lands between `MULTI` and `EXEC`, and no transaction is finished on another
  connection than the one it began on. The entry is pipelined like one command, where a raw `MULTI`
  and a raw `EXEC` each wait for every earlier reply.
- One promise. The server answers the entry with N + 2 replies. How they are read is a small plan
  (the conversion of each command, the first error) in a queue beside the command queue, allocated
  with the client's first transaction. The two structs that every queued command pays for do not
  grow, which the build now asserts.
- The reply path has one test for "this pair is not settled by one reply", which pub/sub had. A
  transaction shares it (one more bit in the mask).

What a transaction refuses, each with `ERR_REDIS_INVALID_STATE` when the method is called:
`multi()`, the commands the server would run at once instead of queueing (`MULTI`, `EXEC`,
`DISCARD`, `WATCH`, `QUIT`, `RESET` through `send()`, and `UNWATCH` with them), subscriptions, and
`connect()`, `close()` and `duplicate()`. `exec()` on a client that is not a transaction throws
too, and TypeScript does not offer it there. There is no `discard()`: the server has seen nothing
before `exec()`, so dropping the object is the discard.

The type of a transaction is derived, not written out: `RedisTransaction<Replies>` maps over the
members of `RedisClient`, leaves out the thirteen names that are not commands and re-types every
overload to return the transaction with the reply added to the tuple. `exec()` is typed
`[...Replies, ...unknown[]] | null`: a transaction that statements or a loop fill has no known
replies, and its result is `unknown[]`. `RedisTransaction.ExecError` declares `replies` and
`errorIndexes`. A lint holds the list of names to the list the runtime uses, requires every
accessor of the client to be on it, and checks that no method has more overloads than the mapping
keeps (18, which `hsetex` needs).

What it costs a client that never calls `multi()`, measured on two release builds (the stack
without this commit and with it, same toolchain). One call was single-stepped in gdb after 600
warm-up rounds against a RESP stub in the same process:

|                                                          | without                                                | with              |
| -------------------------------------------------------- | ------------------------------------------------------ | ----------------- |
| `redis.get(k)`, callees included                         | 2,854 instructions, 374 conditional branches, 69 calls | 2,815, 373, 67    |
| `redis.send("GET", [k])`, callees included               | 3,351, 436, 81                                         | 3,316, 436, 79    |
| reply path (`handle_response`, its own body) for a `+OK` | 89 instructions, 10 conditional branches               | 87, 10            |
| the same for a message push on a subscribed client       | 248, 36                                                | 251, 38           |
| one client (`estimateShallowMemoryUsageOf`)              | 560 bytes                                              | 576 bytes         |
| host functions of `RedisClient`                          | 209                                                    | 211               |
| binary (`size`, text)                                    | 108,098,150 bytes                                      | 108,085,606 bytes |

So a command and a reply cost no more than they did, a pub/sub push takes two more branches (the
test for a transaction sits in the block that only subscribers and subscription requests enter),
and a client is two words larger. The binary is 12.5 KB smaller because the error path of the 200
command thunks is no longer inlined into each. The first version did cost every command a call
(2,881 instructions for `get()`): the capture serialized with the same generic function as the
queue, and asked the same helper whether a command is a subscription, and with a second caller the
compiler stopped inlining both into the send path. Both are `#[inline(always)]` now. The measured
build is from before the last lint fix (`or` to `or_else` in `settle_unit`), which none of the
measured paths runs.

What one transaction costs its caller, against the awaited raw flow, counted at a RESP stub: 1,000
transactions of two commands are 1,000 writes instead of 4,000, and a transaction of 100 commands
creates 1 promise instead of 102. `exec()` moves the serialized commands into the queue entry
without a copy.

For TypeScript, the fixture of bun-types goes from 116,137 type instantiations to 192,388 with
tsc 6.0.2, nearly all of it for the transaction chains the fixture now has. The declarations alone
cost a project that never calls `multi()` about 2,400.

Tests. `test/js/valkey/reliability/connection-failures.test.ts` has 29 new tests against a RESP
server in the test process, so they need no Redis: the order on the wire with auto-pipelining on
and off, a transaction of 4 MB that the socket takes in many writes, replies that arrive one byte
per read, every result and error shape (three encodings of the null, `EXEC` with too many and too
few replies), a refused `MULTI`, a connection lost with the transaction in flight (rejected, none
of it on the next connection) and before it was sent (sent whole on the next one), the reply plan
after each of those, a client that becomes a subscriber with a failing transaction in flight, a
`PSUBSCRIBE` with two confirmations in front of a transaction, the idle timeout, the process
lifetime and the memory estimate. `test/js/valkey/valkey.test.ts` has 8 against a real server for
each connection type (the conversions, 50 transfers with reads issued in the middle of each, the
error shapes, `WATCH` against a second connection, subscriber mode) and 19 that need no server
(what a transaction refuses, checked against the list the types use, and that every other method
of the client queues and returns the transaction). `test/js/valkey/valkey-gc.test.ts` has one that
counts the live objects: a transaction keeps its client alive, and both are collected when it is
dropped. All 57 fail on Bun 1.4.3 (`client.multi is not a function`). The existing Redis test files
pass on the new build, the raw `MULTI`/`EXEC` test in `integration/complex-operations.test.ts`
unchanged.

A review pass read the first version before the push (17.5 hours) and said not to commit it as
it was. What it found, and what this commit does about each:

- `exec()` had its own admission next to `enqueue` and started the flush whenever the client was
  connected. With auto-pipelining off that wrote a transaction while the `SELECT` of the handshake
  had no reply yet, and when the server refused the database, the transaction ran on database 0
  while `exec()` rejected. The unit now goes through `enqueue` like a command. Two tests hold it,
  and both fail on the first version.
- `exec()` was typed with the exact tuple, which is `[]` for a transaction that statements fill.
  It is the open tuple described above.
- `multi([["set", "a", "1"]])` sent an empty transaction and resolved with `[]`. It throws.
- An error reply to a queued command followed by an `EXEC` that returns an array resolved as a
  success, converted with the wrong command's rules. It rejects with the refused command's error,
  and an `EXEC` array of the wrong length rejects too.
- A transaction could be sent twice, at the price of a copy of its buffer per `exec()` and of a
  second `exec()` that silently repeats commands. It is sent once.
- `watch()` and `unwatch()`, see below.
- The tests did not prove what their names said: five "one piece" tests passed on a `multi()`
  written in JavaScript that sends N + 2 separate commands, three clauses that keep the reply plans
  in step could be deleted with every test green, and the test named for collection never
  observed one. The tests above are the rewritten set.
- The docs had a result that the page never produced, passive sentences where the reader needs the
  actor, and no word about a refused `MULTI`. 36 multi-line comments became one line each or went.

Not done, and what stays as it was:

- `watch()` and `unwatch()`. The first version had them as typed methods, with a count of the
  connections so that a transaction after `watch()` resolves with `null` when the connection that
  watched is gone. The review found that its guard was one slot per client, which the next `exec()`
  of any user of the client consumes, and that such a contract cannot be changed once it ships. It
  is taken out of this commit and is its own piece of work, with the guard carried by the
  transaction. Until then `WATCH` works through `send()` on a client from `duplicate()`, as the
  docs show, and a reconnect drops the watch without notice.
- Raw `send("MULTI")` ... `send("EXEC")` is unchanged, and still unsafe on a client that other code
  uses. The docs say so and point to `multi()`.
- A refused `MULTI` does not stop the commands: they were sent with it. Redis then runs them one by
  one (or, when a raw `MULTI` is open, queues them into that transaction, which Valkey 8 discards
  instead). ioredis and node-redis behave the same. Waiting for the reply to `MULTI` would cost
  every transaction a second write and a round trip. The error has no `replies` in this case.
- A client that becomes a subscriber while a plain command is in flight still fails its connection
  on an error reply to that command. Only the transaction is kept out of that rule.
- The collector is not told about the memory of the client objects (that is so for every
  `RedisClient`). A transaction reports the growth of its buffer, and `exec()` moves the buffer to
  the client's queue without a copy.
- The array form of ioredis and its `[error, value]` results.
- Editors show no JSDoc on the methods of a transaction, because the type is derived.
- Open upstream pull requests that touch the same lines and are not taken in: #45723 removes the
  `Result` that `JSValkeyClient::send` returns, which the refusal of a command in a transaction
  uses. #32858 takes the next bit of `Meta` (this commit uses the one after it) and counts replies
  per entry, which the plan of a transaction could move onto. #39965 and #41645 add fields to the
  promise of a command, which is why the size assertions are written relative to it.

Rebase notes: upstream moved by nine commits when the stack was rebased. It has moved by 18 more
since, which the next sync takes. One of them, #46021, changes `js_valkey.rs`,
`js_valkey_functions.rs` and `valkey-gc.test.ts`, and a trial merge takes it without a conflict in
the files of this commit. Eleven of the 57 patches needed a hand merge and none was dropped.

- Eight were lines next to lines that upstream rewrote, mostly comments: `Bun.semver.parse()`,
  `bun outdated --json`, `Bun.CSV` (the table of published types in `bun-types.test.ts`),
  `#semver:` for git dependencies, `--watch-path` (both sides add a field to `DebugOptions`), Web
  Storage (the line of `TextDecoder` in `ZigGlobalObject.lut.txt`), the `bun.lock` merge,
  `bun pm sbom` and `jsr:` (three files).
- "Did you mean" for `bun run`: upstream #45800 reads the command after the flags of `bun` in
  front of the chain of comparisons that this patch replaces with a table. Both are kept.
- `bun serve`: upstream made `bun bake` always watch and turned the type check before the first
  run into a `let ... else { unreachable!() }` that only knows a file. The static server is a
  third case there, so it stays a `match`.
- S3 metadata: upstream #45888 moved `S3Stat` from `S3Stat.classes.ts` to a schema of the
  bindings generator. `stat().metadata` is now one line in `S3Stat.bind.ts`
  (`b.record(b.string.utf8)`) and a method of the generated trait, and the hand-written getter is
  gone. The entry of 2026-09-27 names the new file.

After the rebase the stack builds, and the test files of the eleven patches pass. Three of them
(`bun-lock`, `bun-install-git-deps`, `jsr`) only do so with a longer timeout than the default 5
seconds, which the debug build with the other work on this machine did not meet: 386, 204 and 92
tests. In `test/internal/source-lints/` the two recursion lints and the `<iostream>` lint run out
of their 5 seconds in the debug build as on the days before, and pass with a longer one. `cargo
clippy` is clean for `bun_runtime`. This entry is dated for the day its work began. Two reviews of
8.5 and 17.5 hours made it the commit of the day after.

Files, as ported on 2026-11-17 to the client core that upstream split off (oven-sh/bun#49153),
and on 2026-11-25 onto the replies of oven-sh/bun#49499 and the database of oven-sh/bun#49548:
`src/valkey/client.rs` (`Expect::Transaction`, `Plan`, `send_transaction`,
`on_transaction_reply`, `Event::Transacted`, `Event::Invalid`), `src/valkey/command.rs`
(`Transaction`, which keeps where its `SELECT` commands are), `src/valkey/tests/client.rs`,
`src/runtime/valkey_jsc/js_valkey.rs`
(`new_transaction`, `send_transaction`, `admit`, `transaction_replies_to_js`),
`src/runtime/valkey_jsc/js_valkey_functions.rs` (`multi`, `exec`),
`src/runtime/valkey_jsc/valkey.bind.ts`, `packages/bun-types/redis.d.ts`
(`RedisTransaction`), `docs/runtime/redis.mdx`,
`test/js/valkey/reliability/connection-failures.test.ts`, `test/js/valkey/valkey.test.ts`,
`test/js/valkey/valkey-gc.test.ts`, `test/internal/source-lints/redis-client-types.test.ts`,
`test/integration/bun-types/fixture/redis.ts`.

### 2026-10-21: `alias` for `Bun.build` and `bun build --alias`

esbuild, webpack, Rollup and Vite can all be told to bundle one package in place of another:
`react` as `preact/compat`, a Node.js module as its browser port, `@app/config` as the file for
production. `Bun.build` could not. Its migration page listed esbuild's `alias` as "Not supported",
the two tests ported from esbuild's suite (`default/PackageAlias`, `default/PackageAliasMatchLongest`)
have been todo since 2023, and `bun build` did not know the flag: `--alias react=preact/compat`
read `react=preact/compat` as a second entry point, and `--alias=react=preact/compat` did nothing.
The ways around it are a `paths` entry in tsconfig.json, which cannot name a built-in module and
is relative to the tsconfig, or an `onResolve` plugin, which the CLI does not have. Now:

```ts
await Bun.build({
  entrypoints: ["./src/index.tsx"],
  outdir: "./dist",
  alias: {
    react: "preact/compat", // and react/jsx-runtime is preact/compat/jsx-runtime
    "node:fs": "memfs",
    "@app/config": "./src/config.production.ts",
  },
});
```

```sh
bun build ./src/index.tsx --outdir dist --alias react=preact/compat --alias @app/config=./src/config.production.ts
```

The rules are esbuild's:

- A key is the name of a package as an import spells it: `react`, `@scope/pkg`, `pkg/sub`,
  `node:fs`. A relative or absolute path, a name with a trailing slash, with `.` or `..` in it or
  with a backslash is an error when the option is read (`Invalid alias name: "./local"`), and so is
  an empty value.
- A key stands for the package and for the paths in it. The longest key that is the import, or a
  directory above it, is used, and the rest of the import is kept: `pkg/foo/bar/baz` with a key
  `pkg/foo` is `<value>/bar/baz`. A key is not a prefix of a name: `react` says nothing about
  `react-dom`. `import "pkg/"`, which is how a package is told from the Node.js module of the same
  name, is the value without the slash.
- The value is looked up from the working directory, not from the file that has the import. A
  dependency somewhere in `node_modules` that imports `react` gets the `preact` of the project,
  and not one that happens to be installed next to that dependency. A relative value is relative
  to the working directory as well.
- It is used once, and first. The value is not looked up as a key (`{ a: "b", b: "./c.ts" }`
  bundles the package `b` for `a`). A built-in module can have an alias with every target.
  `external` and `packages: "external"` are asked about the value, so a library build prints
  `import ... from "preact/compat"`, in JavaScript and in a CSS `@import` or `url()`. The value can
  be one of the in-memory `files`, and a file there that is named like the import does not hide
  the alias.
- Plugins come before it. `onResolve` gets the name as the file has it and what it returns is
  used. The alias is for what no plugin resolves, and plugins are not asked about the value. A
  plugin can set `build.config.alias` in `setup()`.
- An alias that cannot be found fails the build with both names, and says where it was looked for:

  ```
  error: Could not resolve: "preact/compat" (originally "react")
  note: "react" was replaced with "preact/compat" by the "alias" option. An alias is resolved from the current working directory, not from the importing file.
  ```

  An import that is allowed to fail (`try { require("optional") } catch {}`) keeps its own name.

Where it lives was the question of the day. The first draft put the step into the resolver and a
design review moved it. The bundler reads the name of an import before the resolver does (the
shortcut that keeps built-in modules out of a `target: "bun"` bundle, then the plugins, then the
in-memory `files`) and after it (the name an external import is printed under, the text of the
error), so a step in the resolver cannot give a built-in module an alias, cannot print the new
name and cannot name both in the error. It would also put a test on every `import` and
`require()` of the runtime, which shares that function. So it is one step in
`BundleV2::resolve_import_records`, the loop every import record of a build goes through:

- Above the built-in shortcut the loop looks the name up (`alias_substitute`, on the name the file
  has, so a record that comes through the loop again is not given the alias of its alias) and,
  for a record with an alias, asks the plugins at that point. From there on every rule reads
  `specifier`, which is the value, and `(source_dir, importer)`, which are the working directory
  and a file in it. Nothing is written to the record before the resolver has answered.
- An import that a plugin's `onResolve` had no answer for goes back through the loop
  (`resolve_records_of_parsed_file` with `PluginAnswer::Declined`), so the step exists once. The
  plugins are not asked a second time, and a module that a plugin named (`PluginAnswer::Path`)
  has no alias. Upstream sends every such record back through the loop since oven-sh/bun#48884.
  Until then this commit carried a re-entry of its own for the records with an alias.
- The resolver, the transpiler and the runtime's module loader have no line of this:
  `git diff --stat -- src/resolver src/jsc src/bundler/transpiler.rs` is empty. A build without
  `alias` pays one emptiness test per call of the loop and one branch per import record that is
  not taken. `BundleOptions` and the CLI's `BundlerOptions` each grow by one empty `Vec` (24
  bytes).

The hunks sit next to `external` and `allowUnresolved`, which are upstream's lines, and the type is
a file of its own (`src/options_types/package_aliases.rs`), so the commit applies to upstream main
with a conflict in this file only.

A review of the finished diff raised sixteen points, and all of them held. Fixed:

- An external value was written into the text of the record's path only. A CSS `@import` prints
  another field, so the stylesheet of a library build still imported the key. The whole path is
  replaced now.
- A plugin that wraps a package answers with a module whose path is the name of the package, and
  has no answer for the import of the real one inside it. The graph looks records up by the text
  of their path, so that inner import was bound to the wrapper before the loop saw it, and the
  alias was skipped without an error. The record's index is reset before it goes back through the
  loop, and a record with an alias whose file is already in the graph takes the path of that file.
- With `target: "node"` the bundler's runtime imports `node:module` for `require()`. An alias for
  `node:module` caught that import too, and the bundle threw on its first line. The runtime's
  imports have no alias.
- Tests for what had none: the lone trailing slash, keys that are not in the order of their
  length, a declined import whose alias does not resolve, a built-in value after a plugin.

Cut, because the same review showed it is not a small thing: an entry point that is the name of a
key. The first version looked such an entry point up as a file and then as the value. Six of the
sixteen points were about it: a key with a slash in it fails earlier, where the root directory of
a single entry point is worked out; the value was not looked up in `files`; an entry point the
`browser` field disables panicked; the error named one name; and after a plugin the output was
named after the key instead of the file. An entry point is looked up as it is written, and the
docs say so. esbuild gives entry points the alias, so this is the one place the rules differ.

Not done, and for whoever picks this up:

- `Bun.build({ watch: true })` (2026-10-09) does not watch for the file a relative value names
  when that file is missing: it looks next to the importer, and the value is relative to the
  working directory.
- An external value in an HTML tag (`<script src="cdn-lib">` with an alias to a URL) builds, and
  the tag keeps its text.
- `with { type: "sqlite" }` imports and macro imports have no alias. The first is opened by the
  runtime from where the output file is, the second is resolved while its file is parsed.
- `--check` resolves imports for the type checker with tsconfig.json only.
- No `alias` in bunfig.toml or in the shell completions, and none for `bun build --app`, the dev
  server and HTML routes of `Bun.serve`. `--alias` with `--no-bundle` or `--app` is an error
  rather than a flag that does nothing.
- The working directory is the process's, read when the import is resolved, as for entry points.

Measured: the two counts above, and an A/B of one 20,000-module build (the graph of
`edgecase/DeepImportDiamondDAG`) on debug builds with and without the patch, two runs each in
turn: 112.3 s and 93.4 s without, 119.0 s and 102.4 s with. The spread between two runs of one
binary (19 s) is larger than the difference, so this shows nothing beyond "not slower by much".
Instruction counts on release builds, which would be the real number for the branch per record,
were not taken: valgrind, perf and strace are not in the build container, and no release build of
either side was made.

Rebase notes: upstream moved by 18 commits to 9b4284f788, three of them large, and 28 of the 57
patches needed a hand merge. Nothing was dropped.

This run and the run of 2026-10-20 overlapped. That run had not pushed when this one began, so this
one started from the 57 patches of 2026-10-18 and rebased them itself: over the nine upstream
commits that run had rebased over, and nine more. The commit of 2026-10-20 was then picked onto
this stack, under this one. It applies without a conflict outside this file. The eleven hand merges
its entry lists are not in this history, the ones listed here stand in for them. The first push of
this run (53dc87b3f9) left `redis.multi()` out of `main` from 14:19 to 18:34 UTC: a `git fetch` of
the fork right before `git push --force-with-lease` moves the lease to what another run has just
pushed, and the push then goes through. Before a forced push, compare the fetched tip with the
commit the run started from.

- Upstream rewrote the coverage converter (oven-sh/bun#45677): a line is executable if the source
  map has code of it, counts come from JSC's ranges, and the module itself, the function body of a
  generator or an async function and a static block are no longer functions. The three coverage
  patches were written against the converter it replaced.
  - Ignore hints (2026-09-16) keep `Report::ignore_lines` and now take the lines of a function and
    of a statement from the new converter's offsets. The function Bun wraps a CommonJS module in is
    no longer reported as a function of the file when there is a source map, so the guard that kept
    it from being ignored is for files without one.
  - `collectCoverageFrom` (2026-09-26): the report of a file that nothing loaded is one range over
    the whole text for the lines, plus the functions JSC's parser lists, through the same
    `convert`. The C++ side lists what a load lists under the new rules (no range for the module,
    none for generator and async bodies or static blocks). A module without functions now reports
    0 of 0 functions, which the table shows as 100.00 next to 0.00 for lines, as Jest does. In a
    `// @bun` file without a source map a last line without a newline is counted.
  - The HTML reporter (2026-10-14) needed its error type merged with upstream's
    `generate_code_coverage`, which returns whether the report was written.
  - The expected numbers of the fixtures changed with the converter (a function that never ran
    has its body lines uncovered now, a line with only a brace is not executable), and the tests
    were updated to them. `coverage.test.ts` passes (68 tests, 1 skipped).
- Upstream's hardening pass (oven-sh/bun#46021) reworked the shell's `IOReader`. It now drops its
  listeners after EOF and after an error, which is what the `kill()` patch (2026-09-15) had done,
  so that part of the patch is gone. Its new `cat.test.ts` found a hang in this stack: the `wc`
  patch (2026-08-15) reads a file or a directory on stdin without polling it, the reader does not
  read an fd again after a read of it failed, and so a second `cat` of a failed stdin waited
  forever. `IOReader` keeps the error now and hands it to a listener that starts later. The same
  pass added three task tags (the count the two loop tags of this stack assert is 88), a
  `bail_out` for `bun test --bail` that `--reporter=json` and `--last-failed` write their files
  in, and made `FileSystem::top_level_dir` a method, which four patches read as a field.
- `S3Stat` moved to the bindings generator (oven-sh/bun#45888). The `metadata` getter of
  2026-09-27 is a line in `S3Stat.bind.ts` (`b.record(b.string.utf8)`, cached) and a method that
  returns the pairs.
- Smaller ones: the transpiler cache is at version 38 (`import.meta.glob()`), the table of root
  commands from 2026-08-28 takes upstream's skipping of flag values, `bun serve` has an arm in
  upstream's new check of what is type-checked before a run, and a dozen test files and comments
  that both sides had added to.

After the rebase the stack builds and these test files were run on the debug build: `coverage`
(68), the shell (`wc`, `head`, `tail`, `sort`, `uniq`, `kill`, `parse`, `bunshell`, `exec`, `cat`),
`s3-metadata`, `perf_hooks`, `filesink`, `test-last-failed`, `semver` (484), `import-meta-glob`,
`bun-serve-compress`, `static-server`, `run_command`, `filter-workspace`, `bun-pm-sbom`, `storage`,
the new and changed parts of `bun-test`, `watch`, `hot`, `bun-pm` and `bun-install-git-deps`, the
type tests (24) and the source lints (186). They pass. What does not pass on this build is slow,
with or without this stack's code: the six recursive scans of `glob/scan.test.ts` (30 s each, 8 s
on the release build), three `--compile` tests of `bundler/cli.test.ts` (a debug executable is 1.2
GB), `edgecase/DeepImportDiamondDAG` and the 400-build test of `bun-build-api.test.ts` (see the A/B
above), and the memory tests of `shell/leak.test.ts`. `snapshot.test.ts` has one upstream test that
expects colors, which a run into a file does not have.

For `redis.multi()` on this stack: the build container has no Docker daemon, so the tests ran
against a local Redis 8.0.2 with the TCP port, the TLS port and the users of the test image.
`valkey.test.ts` (1084, 2 skipped), `reliability/connection-failures.test.ts` (87, 1 skipped, 1
todo) and `valkey-gc.test.ts` (26, three upstream tests of it with more than the default 5 seconds)
pass on the debug build. So do the other twelve files of `test/js/valkey/`, except for two upstream
snapshots of a message of the server: this Redis adds `, with args beginning with: ` to
`ERR unknown command`, and bun 1.4.3 fails the same two against it.

For `alias`: the two esbuild tests, 17 cases in `bundler_edgecase.test.ts`, 3 in
`bun-build-api.test.ts` and 7 in `cli.test.ts` pass on the debug build and fail on bun 1.4.3. The
bundler suites that go through the same loop pass after the change: `esbuild/default` (165),
`bundler_plugin` (68), `bundler_barrel` (70), `bundler_files` (28), `bundler_html` (25),
`bundler_browser`, `bundler_bun`, `bundler_allow_unresolved` and the rest of `bundler_edgecase`.

Files: `src/options_types/package_aliases.rs` (new), `src/options_types/lib.rs`,
`src/options_types/context.rs`, `src/bundler/options.rs`, `src/bundler/bundle_v2.rs`
(`alias_substitute`, `alias_base`, `log_aliased_resolve_error`, the step in
`resolve_import_records`), `src/ast/lib.rs` (`Log::add_resolve_error_with_note`),
`src/runtime/api/JSBundler.rs`, `src/runtime/api/js_bundle_completion_task.rs`,
`src/runtime/cli/Arguments.rs`, `src/runtime/cli/build_command.rs`,
`packages/bun-types/bun.d.ts`, `docs/bundler/index.mdx`, `docs/bundler/esbuild.mdx`,
`docs/snippets/cli/build.mdx`, `test/bundler/expectBundled.ts`,
`test/bundler/esbuild/default.test.ts`, `test/bundler/bundler_edgecase.test.ts`,
`test/bundler/bun-build-api.test.ts`, `test/bundler/cli.test.ts`,
`test/integration/bun-types/fixture/build.ts`.

### 2026-10-25: server-side copy for S3, `copy()` and `copyTo()`

Bun's S3 client could not copy an object inside the service. `write()` with an S3 file as its
data downloads the object and uploads it again, and there was no other way: no request of the
client could carry `x-amz-copy-source`. oven-sh/bun#29595 (open since April, 8 upvotes) asks for
"a first-class server-side copy operation" as the second of its four items, and one comment there
describes the pipeline that needs it: an upload goes to a quarantine key, is scanned, and is then
promoted to its final key with CopyObject and `x-amz-copy-source-if-match`, so that the bytes that
passed the scan are the bytes that are promoted. That team keeps `@aws-sdk/client-s3` installed
for this one call, because a download and an upload do not fit in a 256 MB pod and lose the
condition. No pull request, open or closed, has the header. Now:

```ts
import { s3, S3Client } from "bun";

// two keys in the bucket of the client
await s3.copy("uploads/photo.jpg", "archive/photo.jpg");

// from a file: to a key next to it, or to another bucket
const photo = s3.file("uploads/photo.jpg");
await photo.copyTo("archive/photo.jpg");
await photo.copyTo("photo.jpg", { bucket: "backups" });
await S3Client.copy(photo, backups.file("photo.jpg"));

// promote the object that the scanner read, and no other
const upload = await fetch(s3.presign("quarantine/upload.bin"));
const etag = upload.headers.get("etag");
if (!upload.ok || !etag) throw new Error("cannot read the upload");
await scan(upload.body);
await s3.copy("quarantine/upload.bin", "files/upload.bin", {
  copySourceIfMatch: etag,
});

// a new object with its own type and metadata, or the same object in another storage class
await s3.copy("uploads/scan-0001.bin", "reports/january.pdf", {
  metadataDirective: "REPLACE",
  type: "application/pdf",
  metadata: { reviewed: "yes" },
});
await s3.copy("logs/2025.tar", "logs/2025.tar", { storageClass: "GLACIER_IR" });

const { etag: copied, lastModified } = await s3.copy("a.txt", "b.txt");
```

A copy is one CopyObject request: a `PUT` of the destination that has no body and names the
source in a header. It is signed with the credentials of the destination and goes to the endpoint
of the destination. The promise resolves with `{ etag, lastModified }` from the answer, the entity
tag in its quotes as `stat()` has it. Against the S3 server of the tests, a copy of 1 MiB is
one request with no body, where `write(key, s3.file(source))` is two requests and 1 MiB in each
direction.

There are three ways to call it, and they are one function underneath. Each has one rule for
where a key is:

- `client.copy(source, destination, options?)`, and so `Bun.s3.copy()`: two keys in the bucket of
  the client, or in the `bucket` of the options. As every other method of a client, it takes no
  `S3File`.
- `file.copyTo(destination, options?)`: the destination is an `S3File`, or a key at the endpoint
  and in the bucket of the file, with the credentials of the file. Nothing else of the file goes
  to the new object: not its `acl`, its storage class, its type or its metadata.
- `S3Client.copy(source, destination, options?)`: each is a key or an `S3File`. A destination key
  is read with the environment and the options, as in the other static methods, also next to a
  source `S3File`. A source key is read with the credentials of the destination.

A key is a path as in each other method: with credentials that have no `bucket`, its first part is
the bucket.

The options are those of the destination, as the options of `write()` are those of the object it
makes: its credentials, its `bucket`, its `acl` and `storageClass`. A source that is a key is in
the bucket of the destination, so `client.copy("a", "b", { bucket: "other" })` copies inside
`other`. A source in another bucket is an `S3File`, which knows its bucket. The AWS SDK has the
same two parts: its request is addressed to the destination, and the source is a path that has
its own bucket in it. `requestPayer` is the one option that is for the request and not for the
object: the request reads the bucket of the source too. So Bun sends it when the destination has
it, or the `S3File` of the source, and a call can still say `false`.

What the new object is made of follows CopyObject:

- Without `metadataDirective` it has the `type`, the `contentDisposition`, the `contentEncoding`
  and the metadata of the source, and each other header that the service keeps. The request sends
  none of them. `metadataDirective: "COPY"` is the same copy, and the request says so in
  `x-amz-metadata-directive`, for a bucket policy that asks for the header.
- With `metadataDirective: "REPLACE"` the copy stores what an upload to the destination stores:
  the four of the call, then the metadata of the file or of the client and the type of the file,
  then the type that the extension of the key gives. One test compares the headers of a copy
  with the headers of `write()` to the same destination, for settings on the client, on the file
  and on the call.
- `"REPLACE"` is all or nothing on the service. The new object has only what the request sends,
  so the `Cache-Control`, `Content-Language` and `Expires` of the source are gone too, and Bun
  has no option that sets them. That is why Bun does not turn it on for the caller: a call that
  has one of the four options without `"REPLACE"` throws. The other choices were weighed.
  To ignore the option (the REST API, the SDK) is a copy that did not do what the call said. To
  replace without a word (aws-cli v1 with `--metadata`) loses the headers that the call did not
  name. To read the source first and give everything again (aws-cli v2, rclone) is a second
  request, and needs three options that Bun does not have.
- The `acl` and the `storageClass` are never those of the source. The service takes them from the
  request, so they are the ones of the call, of the file or of the client, as for an upload. That
  is also how an object changes its storage class: a copy onto itself with `storageClass`.

Four options are conditions on the source: `copySourceIfMatch`, `copySourceIfNoneMatch`,
`copySourceIfModifiedSince` and `copySourceIfUnmodifiedSince`, named after the fields of the AWS
SDK. A time is a `Date`, as in the SDK, and goes out as an HTTP date. The first build took a
string too and sent it as it was. The self-review showed that a service does not apply a time
that it cannot read, so `"garbage"` made a copy without a condition. Only `undefined` is no
condition: `null` throws, because `headers.get("etag")` is `null` for a response that has no
entity tag, and an entity tag of spaces throws as an empty one does. `new Date(0)` is a date. A
date after the year 3000 throws: the writer of HTTP dates that Bun has does not check the result
of `gmtime_s`, which on Windows has no later year (read in the source, not run on Windows).

An error of a copy is an `S3Error` with the source in `path` and the destination in `dest`, which
is what `fs.copyFile()` gives its errors. `dest` is set where the copy fails, as a property that
a program can delete. The struct that the other eleven S3 callbacks share with C++ is as it was.
Two answers need care. CopyObject can answer 200 and carry an `<Error>` document, which is an
error here, through the check that CompleteMultipartUpload already had. And a 200 that is neither
that nor a `<CopyObjectResult>` (the page of a proxy) is the error `InvalidResponse`, not a
success with an empty entity tag. The arm of CompleteMultipartUpload still resolves for such a
page. That is upstream's behaviour, oven-sh/bun#34044 and oven-sh/bun#45701 are about it, and
this commit does not change it.

What rejects without a request, as in each other method: credentials without a key pair
(`ERR_S3_MISSING_CREDENTIALS`, and before the keys are looked at), and a source or a destination
that has no key or no bucket (`ERR_S3_INVALID_PATH`). Both are an `S3Error` with `path` and
`dest`. What throws before a promise exists:

- an argument that is not a key or an S3 file;
- a `slice()` for the source or the destination: CopyObject has no range;
- a source `S3File` at another service than the destination. The request goes to the
  destination, and a service answers 200 for a key of its own that has the same name. The design
  review saw exactly that against two servers: the copy of a stale object, and no error. Amazon
  S3 is one service in each of its three partitions, whatever the region, and a host of Amazon is
  Amazon S3 only with an `s3` label: MinIO on the host name of an EC2 instance is not. R2 is one
  service in each account and jurisdiction. Another service is one host and one path of the
  endpoint, without the bucket of a virtual hosted-style host name. The scheme is not a part of
  it;
- a `bucket` that is not the bucket of a virtual hosted-style host name. Each other method of
  such a client sends its request to the host and does not read `bucket`. A copy has to name its
  source as a bucket and a key, so the first build read `bucket` there, and one `S3File` was one
  object for `text()` and another for `copyTo()`. Now Bun reads the bucket from a host name of
  Amazon S3 or of R2, which say where it is, and needs `bucket` to be the first part of another
  host name. An access point, a PrivateLink host and a proxy whose host name does not start with
  its bucket cannot be the source of a copy;
- an option of the four without the directive, as above;
- a condition of the wrong type or value, as above;
- more than 232 metadata keys with `REPLACE`, from the call, the file or the client: an upload
  takes 238, and a copy can add six headers of its own to the 250 that the HTTP client sends.

Where it lives was decided by a design review before the code was written (4.5 hours). It traced
the request through 16 frames and found four places that have to change in any design: the
surface, one request function, the signer, and the reader of the answer. It compared six
designs:

- Sign the copy as a presigned URL, which already signs extra headers (the smallest patch). A
  bucket policy that requires `s3:authType=REST-HEADER` answers 403 to it, the signature and the
  session token are in the URL and in the verbose log, and a session token of 2,000 bytes is
  refused where header signing takes it.
- One flag per header in `SignedHeadersKey`, as the other signed headers have. The list of a full
  copy is 320 bytes and the buffer for it has 256, and `SignResult` would grow by 96 bytes in
  every S3 request.
- An open sorted list of extra headers that is merged into the canonical request after it is
  written. It reads the canonical request back on every copy, nothing can test its order, and the
  rewrite of oven-sh/bun#45440 leaves it nothing to read.
- A signer around one ordered header list for every request. That is the shape of botocore and of
  oven-sh/bun#39210 (open), and oven-sh/bun#46746 calls a generic sorted list "the right end
  state". Nothing in a copy needs it, and a new abstraction across the signer is for the
  maintainers to agree to first.
- CopyObject with a second path through UploadPartCopy for a slice or for more than 5 GB: a
  second multipart state machine that nobody asked for.
- No change.

It also ruled on `Bun.write(s3File, otherS3File)`: that stays a download and an upload. For an
object that is stored with `Content-Encoding: gzip`, the download decodes, so `write()` stores
4,096 decoded bytes where a copy stores the 40 bytes of the source, and oven-sh/bun#46863 (open)
pins the two requests of `write()` with a test. The docs of a copy say what `write()` stores.

What was built is the design it picked. The six copy headers are a closed set, named in one new
file of the signing crate (`src/s3_signing/copy.rs`), and they travel in the sorted list of signed
headers that the metadata patch of 2026-09-27 gave the signer:

- The list has a type of its own now, `AmzHeaders`. `Metadata` was that list, and six headers
  that are not metadata do not belong in a type of that name. `Metadata` keeps `insert()` for an
  `x-amz-meta-*` key and derefs to the list. The signer and the request options take the list.
  This is a name and not the generic list of the fourth design: the list is for the headers that
  sort between `x-amz-content-sha256` and `x-amz-request-payer`, and a constant assertion checks
  at compile time that each of the six names does.
- `CopyHeaders` takes the credentials and the path of the source, the four conditions and the
  directive, and gives back the list: the copy headers and, for `REPLACE`, the metadata, sorted
  by name.
- The value of `x-amz-copy-source` is `bucket/key` by the rule the signer has for the path of a
  request (one leading slash off, the bucket of the credentials or the first part of the path,
  slashes trimmed, `\` read as `/`, percent-encoded), so that a copy reads the object that
  `stat()` of the same key describes. The first build had a copy of that rule. Now the rule is
  one macro, `bucket_and_key!`, that `sign_request` and the copy both expand. A macro and not a
  function, because the macro leaves the machine code of `sign_request` as it was and a function
  does not (the self-review built both: 0 and 3,671 lines of disassembly differ).
- An endpoint can have a path, and `sign_request` puts it before the bucket and the key. Amazon S3
  and R2 have the S3 API at the root of a host, so there the path is a part of where an object is
  and the source has it. In another host the path is where the S3 API is, as the docs have it for
  Supabase, and the source does not have it.
- The two functions that write the signed headers, `SignedHeaders::write` and
  `CanonicalRequest::format`, test for the list before they write `x-amz-content-sha256` and
  `x-amz-date`, where they tested after. A request without a list writes the two names as one
  literal, as before. A request with a list writes `x-amz-content-sha256`, the entries that sort
  before `x-amz-date`, `x-amz-date`, and the rest. Metadata is all in the rest, and one compare of
  the first name says so.
- `SignResult`, `SignedHeadersKey` and the presign branch are as they were.
  `execute_simple_s3_request` is too: it already adds each entry of the list to the request after
  it is signed.
- The answer has its own arm, `Callback::Copy`. The request is `s3::client::copy`, a wrapper as
  `stat` and `delete` have one. The arguments, the options and the promise are in
  `src/runtime/webcore/s3/copy.rs`.

The window of the list is what it can carry later without a change of the signer:
`x-amz-copy-source-range`, the headers of a source that is encrypted with a key of the customer,
grants, object lock and `x-amz-expected-bucket-owner` sort inside it. `x-amz-checksum-algorithm`
sorts before `x-amz-content-sha256`. `x-amz-tagging` and `x-amz-tagging-directive`, the
encryption of the destination, the website redirect and `x-amz-source-expected-bucket-owner` sort
after `x-amz-request-payer`. None of those fits. The first of them needs the writers to split at
the fixed names around the window as they now split at `x-amz-date`, or the generic list.

What it costs a program that never copies, on two release builds (the stack without this commit
and with it, same toolchain):

|                                                                        | without                                      | with                   |
| ---------------------------------------------------------------------- | -------------------------------------------- | ---------------------- |
| `sign_request::<false>` (disassembly)                                  | 3,416 instructions, 299 conditional jumps    | the same, none differs |
| `SignedHeaders::get`, `execute_simple_s3_request`, the `stat()` thunk  | 68, 756 and 145 instructions                 | the same, none differs |
| `CanonicalRequest::format` for a `stat()`, callees included            | 2,780 instructions, 494 conditional branches | 2,779, 494             |
| the same for an upload without metadata                                | 2,776, 494                                   | 2,775, 494             |
| the same for an upload with 1, 3 and 10 metadata keys                  | 3,414, 4,678 and 9,232 instructions          | 3,529, 4,795 and 9,356 |
| `SignedHeaders::with_metadata` for an upload with 3 keys               | 241 instructions, 42 conditional branches    | 312, 47                |
| `S3HttpSimpleTask::on_response` for a `stat()`, its own body           | 190 instructions, 24 conditional branches    | 190, 24                |
| `SignResult`, `SignOptions`, the request options, the task, `Metadata` | 488, 128, 144, 3,176 and 24 bytes            | the same               |
| 21 requests and 4 presigned URLs, recorded with a fixed clock          |                                              | 0 of 25 lines differ   |
| host functions of `S3Client` and `S3File`                              | 20                                           | 23                     |
| binary (`size`, text)                                                  | 108,623,540 bytes                            | 108,656,564 bytes      |

The disassembly is `objdump` of the two binaries without addresses. In `sign_request` the only
lines that differ are two calls of `encode_uri_component`, which has the same body under another
mangled name, because the signing crate now instantiates it itself. The instruction
counts are one call that was single-stepped in gdb, the third of its kind, with the clock fixed
by a preload shim. They repeat exactly for these functions. The count of a whole `stat()` or
`write()` call does not (29,191 to 29,203 for `stat()` on one binary), so it is not in the table:
the two binaries are inside each other's range.

So a request without metadata runs the instructions it ran. An upload with metadata pays about
190 instructions more for its signature, 115 to 124 in `format` and 71 in `with_metadata`, with
12 more conditional branches and no allocation: `split_at_date` is 61 instructions in each of the two writers, and the loop over the
entries is now a function of its own. A whole `write()` with three metadata keys is about 66,500
instructions.

The binary is 33,024 bytes larger for three host functions (`client.copy`, `S3Client.copy`,
`copyTo`), three table rows and the code behind them: 28,613 bytes in 27 new functions, 148 bytes
in seven functions that were there (`on_response` with its new arm, the two writers,
`Metadata::insert`), and tables, strings and alignment for the rest. The first build was 34,304
bytes larger. Of those, 7,644 were in the eleven S3 callbacks that never copy: a fourth field in
the error struct had changed what the compiler inlines there. With `dest` set where a copy
fails, no function outside the seven changed its size.

What a copy itself costs, on the debug build: 40 calls of the allocator from the call to the
return of the promise (64 with four conditions, `REPLACE` and three metadata keys), where
`stat()` makes 28. The 12 more are the two keys, each of which becomes a file of its own with a
copy of the credentials. In the release build the call is about 35,800 instructions, where
`stat()` is about 29,200.

Not done, and what differs:

- One request copies at most 5 GB on Amazon S3. For more, the service answers `InvalidRequest`
  and Bun passes it on. This is the lasting limit of `copy()`, not a first step: a copy in parts
  (UploadPartCopy) carries nothing of the source over, so it would need a read of the headers and
  the tags of the source and options that Bun does not have, and it would answer 200 for a copy
  that lost them above 5 GB and kept them below. `write()` with the `S3File` is the route above
  5 GB, and the docs say what it stores.
- No `versionId` for the source. It is a suffix of the value of `x-amz-copy-source`, so the
  signer does not change for it.
- No `x-amz-tagging-directive`, see the window above. It belongs with the `tagging` option of
  oven-sh/bun#46746. Once `S3Options` has `tagging`, `S3CopyOptions` inherits an option that a
  copy does not send, and a copy has to throw for it as it does for `type` without `REPLACE`.
- `stat()` does not return the `contentDisposition` and the `contentEncoding` of an object, so a
  `REPLACE` in place reads them with a `HEAD` through a presigned URL, as the docs show. The
  self-review asked for the two fields on `S3Stats` in this commit. They are a feature of their
  own, with `cacheControl` and the others of oven-sh/bun#29595.
- A `<CopyObjectResult>` without an entity tag or without a time resolves, with an empty string
  or an invalid `Date`. The service made the copy, so the promise does not reject.
- A copy is not retried by the S3 client, like `stat()` and `delete()`. The HTTP client under it
  sends a request again when a connection that it used before closes before the answer, and the
  service checks the conditions again. The docs say so, and one test pins it.
- With `REPLACE`, the `contentDisposition` and `contentEncoding` that were given to `file()` or
  to `new S3Client()` are not sent, because `write()` does not send them either
  (oven-sh/bun#46863 repairs that for uploads, and the test that compares a copy with an upload
  fails on the day the two differ).
- `fetch()` with `PUT` to an `s3://` URL still drops the headers of its caller, so a copy that
  is made by hand there stores an empty object and answers 200. That is older than this commit
  and is reported upstream.
- A program that added its own `copy` to `S3Client.prototype` or `copyTo` to an `S3File` now
  shadows or is shadowed by these.
- Nothing here ran against Amazon S3, R2 or MinIO. Each statement about a service is from the
  in-repo server, which follows the documentation of Amazon S3, and the docs name Amazon S3 where
  they state its limit and its error codes.

Self-reviewed before the push (5.3 hours): 39 concerns raised, 37 addressed, none against
the design. The ones that changed behaviour are above: one rule for the bucket and the key of a
source, the bucket of a virtual hosted-style host, the scheme, `Date` only, `null`, an explicit
`"COPY"`, `requestPayer` of the source, `copyTo(key)` without the settings of the file, errors
that reject where they threw, `dest` outside the shared struct, and the type of the list. It
also found that the test server accepted signed headers in any order, so a header that both
writers misplace the same way got 200. `verify()` in `test/packages/s3-server` now sorts the
names as the service does, a request that lists them in another order gets
`SignatureDoesNotMatch`, and the 2,057 tests of that package pass. Not taken: the two fields on
`S3Stats` (above); a change of the HTTP client so that a conditional copy is not sent twice (the
docs and a test state it); one function for the defaults of a file and of a client, named as
oven-sh/bun#46746 names them (that pull request rewrites those lines, and the test that compares
a copy with an upload guards them until then); a test under a bucket policy for the explicit
`"COPY"` (the header and its signature are tested).

A second, short check looked only at what the first one had changed (four reviewers, half an
hour) and found 18 more things, of which 17 are fixed. Four were copies of another object than
the one that `stat()` of the same file reads: an endpoint of Amazon S3 or of R2 with a path, a
bucket whose name ends in `.s3`, a `bucket` option that is the first label of a longer bucket
name in a `s3-fips` host, and two MinIO servers on EC2 host names, which the first fix took for
Amazon S3. The others: two endpoints of one host with different paths were one service, the
range of a date (above), a `Buffer` key that a getter of the options could change, an error
that named the wrong argument, three checks in the tests that could not fail, a worker test
close to its time limit, and five statements in the docs. The one not taken is the empty
`<CopyObjectResult>` (above).

Open for a maintainer, if this goes upstream: that `client.copy()` takes keys only, the option
names of the AWS SDK (`copySourceIfMatch`) or shorter ones, `{ etag, lastModified }` as the
result, and the window of the list or a generic list in the signer.

Tests: `test/js/bun/s3/s3-copy.test.ts` (new, 41 tests) runs against `test/packages/s3-server`,
which verifies the signature of every request and refuses an `x-amz-*` header that is not
signed. It covers the ways to call it with keys and with files, the one request without a body,
what the new object stores with and without the directive (read from the store of the server),
the stored bytes of a gzip object, the headers that `REPLACE` drops, a copy against an upload,
the whole list of signed headers of a copy that has every header, each condition and which of two
decides, the dates at both ends of the range, nine odd keys in both directions
(`sp ace+plus?.txt`, `100%.txt`, `dir/sub/`, `a\b.txt` and others), sources in other buckets, a
Requester Pays bucket of another account, virtual hosted-style endpoints with and without
`bucket`, eight forms of host names of Amazon S3 and of R2 and endpoints with a path (through an
HTTP proxy in the test, in a child process), the hosts that are not one service, credentials
from the `S3_*` and the `AWS_*` variables with a session token, two key
pairs in one copy, the errors with `path` and `dest`, the error for more than 5 GB, a 200 with an
`<Error>`, white space before the result and a page that is neither, what rejects and what throws
before a request, a connection that closes, a request that goes out again, four workers that stop
with 24 copies in flight each, the metadata limit at 232 and at 233 keys (the request at the
limit is read from a raw socket, because `Bun.serve` takes 200 header fields), and 24 copies at
once with a garbage collection on each side. All 41 fail on Bun 1.4.3 and on the
release build of the stack without this commit. The file takes 1.2 seconds on the release build
and 10 on the debug build.

Rows for a copy are also in `s3-moved-store.test.ts` (five: a getter of the options moves and
frees the store of the source, of the destination, or of both), in the missing-credentials block
of `s3.test.ts`, in `s3-argument-validation.test.ts` and in the S3 fixture of
`module-graph-isolation.test.ts` (a copy after the graph is disposed sends nothing).
`test/packages/s3-server/test/auth.test.ts` has the row for the order of the signed headers,
which fails without the change of the server.

Also run on the debug build: the 24 files of `test/js/bun/s3` (553 pass, and 278 need the
credentials of a real service), the new file with `BUN_JSC_validateExceptionChecks=1`, every
snippet of the docs and of the JSDoc (26 copies, in a child process that has the credentials in
its environment), the type tests and the source lints. `cargo fmt`, `clang-format` and `bun fmt`
are clean, and so is the rule of upstream's comment-cop workflow: no comment of two lines or more
in `src/`.

What failed, and why it is not the commit. `s3-list-objects.test.ts` has one test that runs out
of its 5 seconds when the whole directory runs on the debug build, next to a test that parses a
large listing for 12 seconds. It passes when the file runs alone (40 of 40). Two source lints of
the type checker's parser run out of 5 seconds on the debug build and pass with the released
binary, which is how the workflow of the fork runs them (187 of 187).

Built and run on Linux x64 only. Nothing in the commit is specific to a platform.

Relation to open pull requests of upstream. This commit needs the metadata patch of 2026-09-27
(a0b5974ef8) under it, so a cherry-pick onto upstream is the two commits. It reuses the sorted
list of that patch, its heap path for a long canonical request and its loop that adds the entries
to the request. That design is oven-sh/bun#26154 by Ciro Spaciari, closed unmerged. The pair
applies to oven-sh/bun 179664ea89 with a conflict in SOUP.md only. That holds until one of these
merges, and none has a review of a maintainer:

- oven-sh/bun#46746 (`tagging`, and one carrier for the headers of an upload) and
  oven-sh/bun#46863 (defaults for the content headers) rewrite the two writers and the arguments
  of an upload. After them, `s3::client::copy` passes a `PutHeaders` where it passes six
  arguments, `copy::Defaults` is their `S3Defaults`, and the limits of 238 and 232 keys are 237
  and 231. A copy becomes a `CopyHeaders` next to `PutHeaders`.
- oven-sh/bun#45440 streams the canonical request into a hash, so `CanonicalRequest::format` and
  its loop over the entries are written again.
- oven-sh/bun#39210 rewrites `sign_request` and `simple_request.rs`. It has had conflicts since
  August.
- oven-sh/bun#44818 has a parser for the bucket of a host name. The one here reads the two host
  names that the docs show and nothing else.

Rebase notes: upstream did not move since the sync of 2026-10-24, so the 60 patches are on
oven-sh/bun 179664ea89 as they were, with no conflict and nothing dropped. The debug build of the
stack was made from scratch before the work, and the three workflows of the fork were green on
the last push. One commit landed upstream during the work (449877f3e0, `console.groupCollapsed`).
It touches no file of this commit and waits for the next sync.

Files: `src/s3_signing/copy.rs` (new), `src/s3_signing/metadata.rs` (`AmzHeaders`,
`split_at_date`), `src/s3_signing/credentials.rs` (`bucket_and_key!`, `SignedHeaders::write`,
`CanonicalRequest::format`), `src/s3_signing/lib.rs`, `src/runtime/webcore/s3/copy.rs` (new),
`src/runtime/webcore/s3/client.rs` (`copy`), `src/runtime/webcore/s3/simple_request.rs`
(`Callback::Copy`), `src/runtime/webcore/s3/xml_response.rs` (`parse_copy_object_result`),
`src/runtime/webcore/s3/credentials_jsc.rs`, `src/runtime/webcore/s3/multipart.rs`,
`src/runtime/webcore/fetch.rs`, `src/runtime/webcore/S3Client.bind.ts`,
`src/runtime/webcore/S3Client.rs`, `src/runtime/webcore/S3File.rs`,
`src/jsc/bindings/JSS3File.cpp`, `src/runtime/webcore.rs`, `packages/bun-types/s3.d.ts`,
`docs/runtime/s3.mdx`, `test/js/bun/s3/s3-copy.test.ts` (new),
`test/js/bun/s3/s3-argument-validation.test.ts`, `test/js/bun/s3/s3-moved-store.test.ts`,
`test/js/bun/s3/s3.test.ts`, `test/js/bun/module-graph/module-graph-isolation.test.ts`,
`test/packages/s3-server/src/signature.ts`, `test/packages/s3-server/test/auth.test.ts`,
`test/integration/bun-types/fixture/s3.ts`.

### 2026-10-26: cursors for `Bun.SQL`, `query.cursor()`

`await sql`...`` builds one array with every row of the result. `Bun.SQL` had no API to read a
large result in pieces at the pace of the consumer. oven-sh/bun#17181 ("Cursor support for sql",
open since February 2025, 14 upvotes) asks for it, oven-sh/bun#25307 (12 upvotes) was closed into
it in August with the words "neither shape is implemented yet", and the tracking issue
oven-sh/bun#15088 still has "Support async iterators" unchecked. Upstream main has
`debug!("TODO PortalSuspended")` where the server says that a row limit was reached. No pull
request, open or closed, has a cursor. kysely-postgres-js 5.0.1 throws `streaming queries is not
supported in Bun.SQL` at the line before its `reserved.unsafe(text, values).cursor(chunkSize)`.

A program can write `DECLARE` and `FETCH` in `sql.begin()` today, and for a `SELECT` that bounds
memory. PostgreSQL refuses `DECLARE` for `INSERT`, `UPDATE`, `DELETE` and `MERGE ... RETURNING`,
for `SHOW` and for `EXPLAIN` (42601), and the caller has the transaction, the cursor name and the
`CLOSE` to manage. The postgres package, which `Bun.SQL` takes its API from, reads all of them
through `cursor()`. Now, on PostgreSQL:

```ts
import { sql } from "bun";

// batches of at most 1,000 rows, asked for one at a time
for await (const rows of sql`SELECT * FROM events ORDER BY id`.cursor(1000)) {
  await send(rows);
}

// or a callback: the next batch is asked for when its promise has resolved
await sql`SELECT * FROM events ORDER BY id`.cursor(1000, async rows => {
  await send(rows);
});

// stop early: leave the loop, or return sql.CLOSE (sql.END is the same value)
for await (const [event] of sql`SELECT * FROM events ORDER BY id`.cursor()) {
  if (isTheOne(event)) break;
}

// in a transaction, the other statements run between two batches
await sql.begin(async tx => {
  const users = tx<
    { id: number }[]
  >`SELECT id FROM users WHERE NOT notified ORDER BY id`;
  for await (const rows of users.cursor(500)) {
    await tx`UPDATE users SET notified = true WHERE id IN ${tx(rows.map(row => row.id))}`;
  }
});
```

The two forms and the token are those of the postgres package: `cursor(rows = 1)` is an async
iterator of batches, `cursor(rows = 1, fn)` returns the query and calls `fn` with each batch. The
iterator has `return()` and `Symbol.asyncDispose`, so `await using` ends it. The 15 cursor tests of
that package and its two tests of concurrent cursors were in `test/js/sql/sql.test.ts` as comments.
They are tests now, without their delays, and pass. MySQL and SQLite throw
`cursor() is not supported by this adapter (PostgreSQL only)` in the call, as `readable()` and
`writable()` do.

What the consumer gets:

- A batch is an array of 1 to `rows` rows, like the result of a query. Its `count` is its number of
  rows, `columns` and `statement` describe it, and `command` is `null` except on the batch that the
  statement ended with. A statement that returns no rows gives no batch.
- The query resolves when the cursor has ended, to an array without rows. `count` is the number of
  rows of all the batches, or the count of the command tag for a statement that returns none.
  `command` is `null` when the cursor stopped before the statement ended, and `affectedRows` is
  then `0`. The count is of the rows that Bun delivered, not of the tag, because the tag of an
  `Execute` counts differently before PostgreSQL 13.
- `.values()`, `.raw()`, `bigint` and a column transform apply to every batch. The values are those
  of `await query` once its statement is prepared: `int4[]` is an `Int32Array` in the first cursor
  as in the tenth. A query that runs with the simple protocol when it is awaited (`sql.unsafe()` and
  `sql.file()` without values, `.simple()`) gives the text values that it gives when awaited.
- A query has one cursor: the first `cursor()` with a callback, or the first iterator that is read.
  Another one throws `ERR_INVALID_STATE`, or rejects so at its first `next()`.

How it reads. The Bind of the statement names a portal (`C1`, `C2`, the lowest number that is free
on the connection), and its Execute has the row limit. Each later batch is one more Execute of that
portal, and it is the same native request, queued again. Every one of these requests ends with its
own Sync and its own ReadyForQuery, so between two batches the connection is where it is between
two statements of a transaction: `idle in transaction`, with the server's `statement_timeout`
counting one batch and not the time of the consumer. No `Flush` is sent. The statement of a cursor
is the unnamed one, parsed for each cursor and cached nowhere, so a cursor cannot fail because a
cached statement went stale: `DEALLOCATE ALL`, `DISCARD ALL` and `ALTER TABLE ... ADD COLUMN`
are tested. A query with the extended protocol is described first (Parse, Describe, Sync), so that
its rows come in binary from the first batch. A cursor on `sql` that reads 7 rows by 3 is 6 round
trips and 12 frontend messages: `BEGIN`, the describe, the Bind with the first Execute, two more
Executes, `COMMIT`.

Who owns the transaction. A portal lives only inside a transaction block, and the server ends it
with the block. One place in Bun sends `BEGIN`, `COMMIT` and `ROLLBACK` for a caller, the `Scope`
code of `src/js/bun/sql.ts`, and a cursor uses that place:

- On `sql`, the cursor takes one connection of the pool and runs in a private transaction scope, as
  the callback of `sql.begin()` does. The end of the loop, `break`, `return()`, `sql.CLOSE` and a
  throw of the loop body or of the callback commit. An error of the server, `cancel()`, a lost
  connection and an iterator that is dropped and collected roll back. When the statement ends, Bun
  sends `COMMIT` before it hands out the last batch, so a batch with a `command` is of a statement
  that is committed, and a `COMMIT` that fails (a deferred constraint) rejects the loop and the
  query with nothing written.
- On the handle of `sql.begin()` or of a savepoint, the cursor reads in that transaction and ends
  with a Close of its portal. It never ends the transaction. A cursor that is open when the
  callback returns fails the transaction, as an open COPY stream does.
- On a reserved connection, the cursor reads in the transaction that is open there (`BEGIN` by
  hand, or `reserved.begin()`), and never ends it. With no transaction open it rejects with
  `ERR_POSTGRES_INVALID_TRANSACTION_STATE` and nothing is written.

The last rule is enforced where the request is written, not in JavaScript. The native connection
writes the statement of a cursor only when no request waits for an answer and the last
ReadyForQuery said that a transaction is open. Until then the request waits, and in no transaction
it is rejected unwritten. So a cursor never runs in autocommit, where its portal would be gone at
the first Sync with the writes of the statement committed. That holds for every order of statements
that a caller sends by hand, and for a `BEGIN` that the server refuses.

`cancel()` between two batches ends the cursor with `ERR_POSTGRES_QUERY_CANCELLED` and leaves the
caller's transaction as it is. With a request on its way the server is asked to stop, and the
cursor rejects with what the server answers (`57014`), as any cancelled query does. A savepoint
that is rolled back ends the cursors that were opened inside it, also those whose query was made
on another handle of the transaction. The `COMMIT` or `ROLLBACK` of `reserved.begin()` ends the
cursors that were opened on the reserved handle meanwhile. Without this, the next request for
their rows would be answered with 34000 and abort the caller's transaction.

What a program that never calls `cursor()` pays. Measured on release builds of the stack without
this commit and with it. `perf`, `valgrind`, `strace` and `bloaty` are not in the container. The
instruction counts are from gdb, one step at a time, which is exact, and from `perf_event_open`
for the whole process. Syscalls are from `qemu-x86_64 -strace`.

| Per                                             | Without the commit     | With it                |
| ----------------------------------------------- | ---------------------- | ---------------------- |
| query: bytes of the native request              | 96                     | 96                     |
| query: bytes of its JS wrapper                  | 64                     | 64                     |
| query: GC cells allocated (cached, awaited)     | 32.06                  | 32.06                  |
| query: instructions of native `run()`, cached   | 2,715                  | 2,666                  |
| query: the same with `prepare: false`           | 3,019                  | 3,008                  |
| query: the same for `.simple()`                 | 780                    | 772                    |
| query: instructions of the dispatch that writes | 1,457                  | 1,457                  |
| query: instructions per message read            | 1,733 / 53 / 2,900     | 1,733 / 53 / 2,900     |
| query: instructions of the whole process        | 29,179 (28,914-29,391) | 29,215 (28,518-29,655) |
| query: the same with a result of 100 rows       | 137,322                | 137,432                |
| query: sendto (42 bytes), recvfrom, epoll_pwait | 1, 1, 1                | 1, 1, 1                |
| `sql.begin()` with one statement: GC cells      | 124.01                 | 124.01                 |
| `reserve()` and `release()`: GC cells           | 34.57                  | 34.57                  |
| savepoint, released / rolled back: GC cells     | 214.07 / 226.07        | 214.01 / 226.08        |
| `new SQL()` on PostgreSQL: GC cells, bytes held | 55.07, 2,893           | 55.07, 2,952           |
| process: host functions of the query prototype  | 10                     | 12                     |
| process: text of the binary                     | 108,629,396            | 108,653,497 (+24.1 KB) |

The "whole process" rows are the slope between 20,000 and 40,000 awaited queries, the median of
five interleaved runs, and the difference is inside the spread. The lower counts of `run()` are
not an optimization: the function was split, and the compiler inlines it differently. What is
written for a plain query is byte for byte what it was, and the pinned wire tests of upstream pass
unmodified.

The first release build of this work was not free, with no new branch in the source: `run()` took 48
instructions more, 30 of them in the dispatch that it calls, and the result 31 more, because the
compiler had stopped inlining three things that got a second caller. Three changes took that back,
and they are in the commit. The writers of Bind and Execute are generic over a `Portal` type, and a
plain query passes `Unnamed`, a type without data, so it writes constants. `run()` and `fetch()`
share one tail in `queue()`. `PostgresSQLStatement::description` is `#[inline(always)]`. The request
of a cursor is found by `dispatch_next` on the status byte, through the compare that was there: the
shared `QueryStatus` has one more value, `Cursor`, and the kind of the request (open, fetch,
suspended, close) is in the one-byte `CopyStream` enum that a request had. The portal id and the row
limit are one number in the `copy` slot of the JS wrapper. A client has three more fields on its
adapter (59 bytes), a `Scope` has one.

What a cursor costs. One round trip for each batch, plus `BEGIN`, the describe and `COMMIT` on
`sql`. On loopback, 1,000,000 rows of three columns take 0.37 to 0.61 s as one array, 0.93 to 0.98 s
with `cursor(1000)` and 0.57 to 0.61 s with `cursor(10000)`. Reading 5,000,000 rows by 1,000 grows
the resident set by 25 MiB, and the same rows as one array by 486 MiB. No native request is
allocated for a batch: a test reads cursors that end in every way and counts the requests that
are alive afterwards. The consumer holds one batch: while the next one is on its way, the one
before it is collected (tested with a weak reference, in both forms).

Limits, each in the docs:

- A cursor on a reserved connection needs an open transaction. `reserved.begin()` gives one.
- With as many cursors, transactions and reservations open as the pool has connections, a query on
  `sql` inside the loop waits, and if each of them waits for such a query, none ends.
- What an `INSERT ... RETURNING` cursor on `sql` wrote is not committed until the cursor ends. The
  rows of an `UPDATE ... RETURNING` or `SELECT ... FOR UPDATE` cursor stay locked until then.
- With `max: 1`, a cursor on `sql` inside a `BEGIN` by hand ends that transaction with its own
  `COMMIT`, as `sql.begin()` does in the same place.
- PostgreSQL plans the statement for the whole result. A plan that streams stops where the consumer
  stops (tested with `nextval`). A sort, an aggregate and every `RETURNING` statement do their work
  before the first batch. PostgreSQL uses no parallel query under a row limit.
- `idle_in_transaction_session_timeout` and, from PostgreSQL 17, `transaction_timeout` count the
  time of the consumer and end the connection (25P03, 25P04).
- On `sql`, an iterator that is dropped without `return()` holds its connection until the garbage
  collector finds it. Then the cursor is rolled back.
- A statement that refuses a transaction block, such as `VACUUM`, has no cursor (25001).
- A reserved handle that is dropped without `release()` while a cursor of it is read ends that
  cursor when the handle is collected. An open COPY stream has the same rule.

Self-reviewed before the push, twice. The first review (6.6 hours) said: keep the API and the
wire, and change who owns the transaction. The first version had a second transaction manager for
cursors beside `Scope`: a conditional `BEGIN` request and a `COMMIT` that the cursors of a reserved
connection shared. The review reproduced four cases where the result and the database disagreed.
A cursor resolved `INSERT` with count 5 and 0 rows stored after a sibling cursor was cancelled. An
awaited `INSERT` on a reserved connection was rolled back by the `cancel()` of a cursor. The end
of a cursor committed a transaction that the caller began. After `DEALLOCATE ALL`, a cursor on
`sql` gave one batch, rejected with 34000 and left its rows committed, because its `BEGIN` was a
cached statement. All of that is gone with the design above, and each case is a test. Of the 59
points of that review, these changed the behaviour: the transaction of a cursor on `sql` belongs
to `Scope`, the statement waits for a transaction on the wire, no transaction is begun or ended on
a reserved connection, the statement of a cursor is the unnamed one, the cursor ends when the
statement ends and not one `next()` later, a batch is never empty, counts are of delivered rows,
the first `cursor()` has the query, portal names are per connection and do not wrap, `cancel()`
reports what the server answered, and only a cursor on `sql` is watched by the collector (inside
`sql.begin()` a collection could turn a rollback into a commit).

A second, short check looked at the rework (eight reviewers, 40 minutes) and found 26 things, of
which 23 are changed. The ones with an effect: an iterator whose `next()` was awaited with no
other reference to it could be collected while it waited, and then held its connection for ever
(a pending call keeps the iterator now). A Close that was written behind a running request kept
a cancel of that request from the server. The `COMMIT` of `reserved.begin()` was aborted by
Bun's own cancel of a cursor on the reserved handle. A savepoint rollback missed the cursors of
a sibling handle. The rest were five sentences of the docs and the types, ten points of the
tests (tests near the time limit, assertions that could not fail, a failed assertion that showed
as a timeout, five branches that no test noticed), and four costs (a walk of the running queries
at every savepoint, an out-of-line call while a statement is prepared, a bound function for each
client, a call for each evicted statement).

Not taken, and why:

- A transaction of its own for a cursor on a reserved connection that is in none. The review's
  reviewers disagreed: refuse, or begin one and refuse the caller's other statements until the
  cursor ends. Refusing can become the other later without a break. kysely-postgres-js calls
  `cursor()` on reserved connections, and its `stream()` outside a transaction needs the second.
- A new name for the `CopyStream` enum, which holds the kind of a cursor request now. It would
  touch about 30 lines of upstream's COPY code. `is_cursor()` is an exhaustive match.
- Routing on `Flags.copy` in place of `Status::Cursor`, and a flag test in `dispatchToPool` in
  place of the handler that `cursor()` swaps in. Both add a compare or a branch to every plain
  query. The numbers above are with neither.
- Plain fields for the portal id and the row limit: the request would be 104 bytes, in the
  112-byte bin of the allocator, for every query.
- `affectedRows: null` for a cursor that stopped early. `ResultMetadata.affectedRows` is a number,
  and the summary would need a type of its own. It is `0`, `command` is `null`, and the docs say
  why.
- The cursor code in a module of its own that loads on the first `cursor()`.
- A rule of its own for a reserved handle that is dropped while a cursor is read (above).

Open for a maintainer, if this goes upstream: the rule for a reserved connection (above), both
forms and the token or the iterator alone, a row-less summary and not the last batch as the
result of the query, `COMMIT` on `break` and on a throw, and what `cursor()` on `sql` does with
`max: 1` inside a `BEGIN` by hand (as `sql.begin()` today).

Tests: `test/js/sql/postgres-cursor.test.ts` (new, 106 tests). Two check that MySQL and SQLite
throw. 93 run against a real server:
both forms, row counts around the limit, `prepare: false`, `sql.unsafe()`, `sql.file()`,
`.simple()`, values against the awaited query, `pg_prepared_statements` after a cursor, every
end on `sql`, in a transaction, in savepoints and on a reserved connection with `BEGIN` by hand
in five orders, the refusal without a transaction, the four cases of the first review, a
`COMMIT` that fails, `cancel()` before the start, while it waits for a connection, between two
batches, after the last batch and with the first or a later batch on its way, a session that the
server ends in three places, the two timeouts of the server, the pool with its connections in
cursors, and the collector (a dropped iterator, an iterator with a call that waits, requests
that are freed). 11 run against a scripted server that records every frontend message: the
frames on a pool, in a transaction, with `prepare: false` and for a query of the simple
protocol, a `BEGIN` that is refused, a statement that waits for the ReadyForQuery of a `BEGIN`
by hand, `cancel()` while `BEGIN` is on its way, and tags that count as PostgreSQL 12 does. All
106 fail on Bun 1.4.3 and on the release build of the stack without this commit. The file takes
3 to 4 seconds on the release build and 18 to 22 on the debug build. The 17 tests in `sql.test.ts`,
one in `sql-debug.test.ts` (`debug` reports `BEGIN`, the statement once, and `COMMIT`, each in the
async context of the code that ran the query) and the byte tests of two new frame helpers in
`wire-frames.test.ts` pass.

Also run on the debug build: `postgres-bind-wire` (61), `postgres-dispatch` (26),
`postgres-simple-query-pipeline` (3), `postgres-prepared-pipeline-reorder` (28),
`postgres-split-prepare-reorder` (2), `postgres-copy` (75), `postgres-connection` (91),
`sql-handles` (258), `sql-pool-transaction-isolation` (18), `sql-reserve-abort` (9),
`sql-prepare-false` (8), none of them modified. Every snippet of the docs and every sentence of
the cursor section that can be tested was run, the type tests pass (24), and so do the source
lints (187, with the release build). `cargo fmt`, `bun fmt` and clippy are clean, and so is the
rule of upstream's comment-cop workflow: no comment of two lines or more in `src/`.
`cargo check -p bun_sql_jsc` passes for Windows, macOS, musl and FreeBSD.

What failed, and why it is not the commit. The MySQL blocks of `sql-debug`, `sql-pool`,
`sql-errors` and `sql-result-columns` fail in this container with "Access denied for user
'root'". Ten tests of `sql.test.ts` and one of `sql-pool.test.ts` fail with and without the
commit, because of how the server of the container is set up: `SQL_ASCII` as its encoding, no
prepared transactions, no role `bun_sql_test_md5`. The subprocess tests of `postgres-listen-notify`
run out of 5 seconds on the debug build when the file runs whole, and pass alone (9) and on both
release builds (61). A test of upstream, `test/internal/prestart-map.test.ts`, failed on the
stack before this commit: the `debug` patch of 2026-09-20 had no entry for its test file. That
patch has the entry now, and this commit has its own.

Built and run on Linux x64 only. Nothing in the commit is specific to a platform.

Relation to open pull requests of upstream. The commit applies to oven-sh/bun 449877f3e0 with
two conflicts, both next to the `debug` patch of 2026-09-20: three lines in the constructor of
`Client` in `src/js/bun/sql.ts`, and the sentence about cursors in the "Logging queries" section
of the docs, which upstream does not have. `test/js/sql/sql-debug.test.ts` is a file of that patch
too. It was not built there. None of these has a review of a maintainer:

- oven-sh/bun#46811 (pipelined `BEGIN`) and oven-sh/bun#45628 (`query.describe()`) each take
  `1 << 10` of `SQLQueryFlags`. The cursor has `1 << 12`. Both add a field to the flags of the
  native request, which is 96 bytes with no byte to spare. After #46811 the statement of a cursor
  still waits for the answer to its `BEGIN`: that wait is what keeps it out of autocommit when a
  `BEGIN` is refused.
- oven-sh/bun#44924 changes the shared `QueryStatus` too.
- oven-sh/bun#40944 and oven-sh/bun#40250 change `PostgresRequest.rs`.
- oven-sh/bun#46529 asks for streaming on the MySQL adapter. This commit is PostgreSQL only, so
  it is the PostgreSQL part of #17181 and does not close it.

Rebase notes: the 61 patches went onto oven-sh/bun 449877f3e0 with no conflict and nothing
dropped, and the three workflows of the fork were green on the last push. The `debug` patch of
2026-09-20 was amended with its line in `test/docker/prestart-map.mjs`, so the 28 patches
between it and this one have new hashes and the same content. Four commits landed upstream
during the work (1341090411 is the last). They touch no file of this commit and wait for the
next sync.

Files, as ported on 2026-11-17 to the request pipeline that upstream split off
(oven-sh/bun#49172): `src/sql/postgres/pipeline.rs` (`Protocol::{Cursor, Fetch, Close}`,
`Step::{Execute, Close}`, `Stage::Suspended`, `refuses`, `on_portal_suspended`),
`src/sql/postgres/frontend.rs` (`execute`, `close_portal`), `src/sql/tests/postgres.rs`,
`src/sql_jsc/postgres/Cursor.rs` (new), `src/sql_jsc/postgres/PostgresSQLQuery.rs`
(`Place::Suspended`, `set_cursor`, `fetch`), `src/sql_jsc/postgres/PostgresSQLConnection.rs`
(`encode`, `write_next`, the ReadyForQuery and PortalSuspended arms),
`src/sql_jsc/postgres/PostgresRequest.rs` (`NamedPortal`, `bind_and_execute`),
`src/sql_jsc/postgres/PostgresSQLStatement.rs`,
`src/sql_jsc/postgres/PostgresSQLQuery.bind.ts` (`fetch`, `setCursor`),
`src/js/internal/sql/query.ts` (`cursor()`, `Cursor`,
`CursorIterator`), `src/js/internal/sql/postgres.ts` (`PortalCursor`),
`src/js/internal/sql/shared.ts`, `src/js/bun/sql.ts` (the transaction of a cursor on a pool,
`abandonCursorsAround`, `CLOSE` and `END`), `packages/bun-types/sql.d.ts`,
`docs/runtime/sql.mdx`, `test/js/sql/postgres-cursor.test.ts` (new), `test/js/sql/sql.test.ts`,
`test/js/sql/sql-debug.test.ts`, `test/js/sql/wire-frames.ts`,
`test/js/sql/wire-frames.test.ts`, `test/integration/bun-types/fixture/sql.ts`,
`test/docker/prestart-map.mjs`.

### 2026-10-27: arithmetic in Bun Shell, `$((i + 1))`

Bun Shell got `while` and `until` on 2026-10-16, and the docs of that patch had to end with "Bun
Shell has no arithmetic expansion yet". So a loop could not count without a program to do it, and
the loop every shell tutorial starts with did not run:
`` $`i=0; while [[ $i -lt 3 ]]; do echo $i; i=$((i + 1)); done` `` threw
`expected a command or assignment but got: "CmdSubstEnd"` before anything ran, because `$((` was
read as a command substitution that starts with a subshell. `$((expression))` is POSIX, so a
`package.json` script that computes a port or a count worked on Linux and macOS, where `bun run`
hands it to `sh`, and failed on Windows, where `bun run` uses Bun Shell. Upstream has no issue and
no pull request for it (its open shell work is `:` in oven-sh/bun#46375 and `${NAME}` in
oven-sh/bun#46691). Now:

```ts
import { $ } from "bun";

await $`echo $((1 + 2 * 3))`; // 7

// count the rounds of a loop
await $`
  i=0
  while [[ $i -lt 3 ]]; do
    echo attempt $i
    i=$((i + 1))
  done
`;

// a name is a variable of the shell or of the environment
await $`echo port $((PORT + 1))`.env({ ...process.env, PORT: "3000" }); // port 3001

// a value from JavaScript has to be an integer
const width = 80;
await $`echo $((${width} / 2 - 1))`; // 39
```

```json
{
  "scripts": {
    "dev": "bun run server.ts --port $((PORT + 1))"
  }
}
```

The expression language is the one of bash: C's integer operators on 64-bit signed integers that
wrap, `**`, `?:`, the comma, `=` and the ten compound assignments, and `++` and `--` on both sides
of a name. Numbers are decimal, octal (`010`), hexadecimal (`0x1F`) or `base#digits` up to base 64.
A name is a shell variable, then an environment variable, and one that is unset or empty is 0. An
assignment sets a shell variable the way `name=value` does. It works wherever a word does: in an
argument, inside double quotes, next to other parts of a word, as the value of an assignment
(`i=$((i + 1))`, `FOO=$((n * 2)) cmd`, `export N=$((2 ** 5))`), in the words of `for`, in `[[ ]]`
and in the target of a redirect. It also runs in a `.sh` file and in a `package.json` script under
`bun run --shell=bun`.

An expression that cannot be evaluated fails its command, which does not run, with exit code 1 and
bash's message on stderr: `bun: 1/0: division by 0 (error token is "0")`. The rest of the script
goes on, which is what Bun Shell already does when a glob matches nothing (bash gives up on the
whole line). The operand that C would not evaluate is read and not run, so `$((0 && 1/0))` is 0 and
`$((1 || x++))` leaves `x` alone.

One rule is not bash's, and it is the one that took the day: data is a number in an expression,
never a part of it. bash reads the value of a variable as an expression of its own, and pastes in
what `$name` and `$(command)` expand to. Then `n=$input; echo $((n + 1))` lets the input assign any
shell variable (`PATH=0`), read one, and print its value in an error message, and one variable that
names itself in a sum keeps the thread busy for 2^n steps. Bun Shell treats `$name` as one word
that is never split or globbed again, and this is the same idea:

- The value of a variable has to be an integer, as in dash. `x="1 + 2"; echo $((x * 3))` is
  `bun: 1 + 2: not an integer (error token is "1 + 2")`.
- What `$name`, `$(command)` and a nested `$(( ))` add is one operand. A signed one goes in
  parentheses, so with `n=-1`, `$((x-$n))` is 6 for `x=5` (bash reads `x--1`, decrements `x` and
  fails). It can also end a number or a name that the script starts, which keeps `$((10#$month))`,
  `$((0x$hex))` and `$((count_$i))`.
- An interpolated JavaScript value follows the same rule and is checked before the script runs:
  `${"1 + 1"}`, `${1.5}`, `${undefined}` and `${"x++"}` throw `Interpolated value in arithmetic
expansion must be an integer`. `{ raw: "1 + 1" }` is the way to build an expression from text.

With integers in the variables, nothing is different from bash.

How it is built:

- Lexer. At `$((` a scan looks for the `))`: the `)` that closes the inner `(` has to be directly
  followed by another, and a parenthesis in a string, in a `$(...)` or in backticks does not
  count. If there is none, this is what it was before, a command substitution that starts with a
  subshell, so `$((cd src && ls) | wc -l)` keeps working. The expression is then read like the
  inside of a double-quoted string, between the new tokens `ArithBegin` and `ArithEnd`: `$x` and
  `$(cmd)` are expansions, and a `*`, a `>`, a `|`, a `;` or a `#` is just text. A double quote in
  it is dropped, as bash does for `$(("1" + 2))`.
- Parser. `SimpleAtom::Arith` holds the expression as a word of its own.
- Evaluator. `src/shell_parser/arith.rs` is a port of bash's `expr.c` in safe Rust, next to the
  brace expansion that lives in the same crate. It evaluates while it reads, with bash's look-ahead,
  so it reports an error at the token bash reports it at. It sees variables through a two-method
  trait. Parentheses, signs, `**`, `?:` and assignments recurse, so they nest 128 deep, with the
  stack check the parser uses, and then fail with bash's `expression recursion level exceeded`.
  Operators that group from the left are a loop (`1 + 1 + ...` 100,000 times is fine).
- Interpreter. `Expansion` runs a child `Expansion` for the expression, checks what each expansion
  in it added, evaluates the text and appends the number. Variables are read where `$name` reads
  them and written where `name=value` writes them, so an assignment in a subshell or a command
  substitution stays there.
- Assignments print their errors. `x=$((1/0))` failed without a word, because `Assigns` dropped the
  error of a value that did not expand (until now only a brace expansion with too many results
  could get there). It writes the message to stderr now, like `for` and `[[ ]]` do.
- Interpolated values. A string with a digit or a special character already reaches the lexer by
  reference, so the lexer can check it where it stands in an expression. A string without one
  (`x`, `x++`) is pasted into the script as text, and in an expression that text is syntax. So once
  a template has a `$((`, such a string comes by reference as well, under a second marker: in an
  expression the lexer checks it, and anywhere else it appends the bytes as the text they would
  have been, so `FOO${name}=1` and `[[ 1 -${op} 1 ]]` after an expression behave as before.

It was checked against bash 5.2 in three ways. The tests are tables: 97 expressions with the value
bash prints and 66 with the message bash prints, plus the scripts around them. A generator of
expressions (valid ones, and ones with a token inserted or removed) ran 2,381 of them through both
shells: the value, the message and the variables afterwards were the same for all but 10, and
those never reached bash's arithmetic (bash reads a `#` after a blank as a comment even inside
`$(( ))`, and `$*` is a parameter Bun Shell does not have). And the diff went through an
adversarial review, four readers with bash and the ASAN build: lexer, evaluator, interpreter,
tests and docs. The evaluator reader ran about 600,000 more generated cases against bash and found
three messages that differed (the token of a division by zero after a line break, a run of names
before a bad number, and the expression quoted for a bad number, which bash cuts at the number).
The other findings are what changed the design above or were fixed here:

- The first version evaluated variable values like bash and only checked values interpolated
  straight into an expression. The readers showed the routes around that (a variable, the
  environment, a command substitution), the sign that joins an operator (`$((x-${-1}))` was
  `x--1`), and the 2^n evaluation that `.timeout()` and `.kill()` cannot stop. Hence the rule.
- That version also passed every value by reference after a `$((`, which cut `FOO${name}=1` into
  two tokens anywhere later in the template. Hence the second marker.
- The scan for `))` did not know that `"$(echo ")")"` nests, so a command substitution that
  released bun runs, `$((echo "$(echo "))")"); echo b)`, became an unclosed expression.
- 127 nested parentheses overflowed a 2 MB stack in the debug build. Hence the stack check.
- A backtick substitution after other text in an expression gave a wrong number with exit code 0.
  The cause is upstream's (below), and the lexer now ends the text before a backtick in an
  expression.

Three faults of upstream's shell turned up on the way. They reproduce on released bun, so they
are upstream's to fix and are not patched in this stack: `echo $( (echo a) )` is a parse error when
the subshell is the last thing in a command substitution, ``echo a`echo 1` `` runs `aecho`, and the
redirect target and the prefix assignments of a command are expanded before its arguments, which
`$((n++))` now makes visible (`echo $n > out$((n++)).txt`; the docs say so).

Not in this patch: the `((expression))` command, `for ((i = 0; i < 3; i++))`, `let` and arrays.

Files: `src/shell_parser/arith.rs` (new), `src/shell_parser/parse.rs` (`arith_end`, `eat_arith`,
`arith_value`, `parse_arith`, the second marker), `src/shell_parser/json_fmt.rs`,
`src/shell_parser/lib.rs`, `src/runtime/shell/states/Expansion.rs` (`arith_expanded`,
`splice_arith_operand`, `ShellVariables`), `src/runtime/shell/states/Assigns.rs` and
`src/runtime/shell/IOWriter.rs` (the error of an assignment), `src/runtime/shell/states/Cmd.rs`,
`src/runtime/shell/interpreter.rs`, `src/runtime/shell/shell_body.rs` (`ArithSeen`, the second
marker, the tokens for the lexer tests), `docs/runtime/shell.mdx`,
`test/js/bun/shell/bunshell.test.ts`, `test/js/bun/shell/lex.test.ts`,
`test/js/bun/shell/parse.test.ts`, `test/cli/run/run-shell.test.ts`.

### 2026-10-30: `FileReader` and `ProgressEvent`

`FileReader` is how code for the browser reads a `Blob`, and it was the one class of the File API
that Bun did not have. `Blob`, `File` and `FormData` are there, so a `File` arrives from
`request.formData()`, and the library it is handed to then fails. With bun 1.4.3,
`JSZip.loadAsync(file)` rejects with `Can't read the data of 'the loaded zip file'. Is it in a
supported JavaScript type (String, Blob, ArrayBuffer, etc) ?`, because JSZip reads a blob with a
`FileReader` and takes it for something else when there is none, and `Papa.parse(file)` throws
`FileReaderSync is not defined`. A test of browser code that reads a file needs happy-dom or jsdom
for this class alone. Deno has `FileReader` and `ProgressEvent`; Node.js has neither. Upstream has
no issue and no pull request for them (a search for "FileReader" finds the Rust type of that name
behind `Bun.file().stream()`). Now:

```ts
const reader = new FileReader();
reader.onload = () => console.log(reader.result); // "data:image/png;base64,iVBORw0KGgo..."
reader.onerror = () => console.error(reader.error);
reader.readAsDataURL(Bun.file("./logo.png"));

// what a library does with the File of an upload
const form = await request.formData();
const zip = await JSZip.loadAsync(form.get("archive") as File);
Papa.parse(form.get("table") as File, {
  header: true,
  complete: result => console.log(result.data),
});

// a large file, with progress
reader.onprogress = event =>
  console.log(`${event.loaded} of ${event.total} bytes`);
reader.readAsArrayBuffer(Bun.file("./video.mp4"));
```

What is there is the interface of the File API: `readAsArrayBuffer()`, `readAsText()`,
`readAsDataURL()`, `readAsBinaryString()`, `abort()`, `readyState` with `EMPTY`, `LOADING` and
`DONE`, `result`, `error`, the six events and their `on...` attributes. `ProgressEvent` is the
interface of the XMLHttpRequest standard, a global of its own with `lengthComputable`, `loaded` and
`total`, because that is what the events are and what `instanceof` in a handler asks for. The
`undici` module exported an empty `FileReader` class and now exports this one.

- A read takes any `Blob`: a `File` of a form, a slice, a `Bun.file()`, an S3 file. It asks the
  blob for its `stream()`, so a file is read in chunks, and a subclass that overrides `stream()` is
  read through its own stream. `progress` says how far the read is, with the bytes so far in
  `loaded` and the size of the blob in `total`: one for the first chunk, then at most every 50
  milliseconds, and one more when the last chunk has arrived. An empty blob fires none. The read
  goes on when the listeners of an event have run, so the events arrive while the data is read (ten
  of them, 50 milliseconds apart, for a 256 MB file in the debug build), and `abort()` in a
  `progress` listener stops the read there.
- `readAsText()` picks the encoding the way the standard says: its argument, then the `charset` of
  the blob's type, then UTF-8, and a byte order mark wins over all three. A label that names no
  encoding is not an error, and the labels of the replacement encoding (`iso-2022-kr`,
  `hz-gb-2312` and four more) give U+FFFD. `readAsDataURL()` uses the type of the blob and
  `application/octet-stream` when it has none.
- The order is `loadstart`, `progress`, `load`, `loadend`. A read that fails fires `error` and
  `loadend`, with no `loadstart` when it fails before its first chunk. `abort()` fires `abort` and
  `loadend` before it returns, nothing of the aborted read arrives afterwards, and `error` is an
  `AbortError` then: the standard does not say so, and Chrome, Firefox and Safari all do it. A
  second read during a read throws an `InvalidStateError`. A read that a `load` listener starts, or
  the code behind an `await` of `load`, takes the place of the `loadend` of the first one, as the
  standard has it.
- `reader.error` is a `DOMException`, as in a browser: `NotFoundError` for a file or an S3 object
  that does not exist and `NotReadableError` otherwise. What the file system or S3 said (`ENOENT`,
  `EISDIR`, `NoSuchKey`) is its `cause`. What a blob throws for its `size` or its `stream()` is
  reported the same way.
- The handler attributes are what HTML says they are: a function keeps its place among the
  listeners when another one replaces it, `null` takes it away, and an object that is not a
  function is kept and not called.
- A pending read keeps the process alive until `loadend`, like a pending `fetch()`.

Both classes are TypeScript (`src/js/internal/file_reader.ts`, about 500 lines) and load when the
global is first read, the way the `EventSource` of 2026-09-01 does: a custom getter on the global
object that asks for the internal module. The globals are not enumerable and can be assigned, which
a polyfill or a test does. The members of the two prototypes are enumerable, as WebIDL has them.

What the module is built on does not come from the global object. The first read of the global can
be inside happy-dom's `GlobalRegistrator.register()`, which asks for the descriptor of every global
while its own `Event` is in place, or under a fake clock that has replaced `setImmediate`. The
first version of this patch took `Event`, `EventTarget` and `setImmediate` from the global object
at that moment. A review of it found that after `register()` and `unregister()` no `FileReader` of
the process fired an event again, that a read queued into a fake clock never ended, and that
`require("undici")` threw in a program that had replaced `Event`. Now a native binding
(`FileReaderBinding.cpp`) hands the module the `Event`, `EventTarget`, `DOMException` and
`setImmediate` of the realm, the way `Undici.cpp` and `node:worker_threads` (oven-sh/bun#40268) get
theirs. `EventSource` had the same fault, and `require("undici")` threw in a program without
`EventTarget`, which upstream's `undici` does not. It got a binding of the same kind in its own
commit (`EventSourceBinding.cpp`, with `MessageEvent` and `AbortController` too).

The part that took thought is when the events are fired. The standard queues a task for
`loadstart` and for each `progress`, and fires `load` and `loadend` from one more task. A browser
runs the promise callbacks of a listener before it fires the next event, because it calls the
listener from native code, and code depends on that: `await` one event, then add the listener for
the next. So `loadstart` and each `progress` is a native `setImmediate` task that the read waits
for. The last task fires `load`, runs the promise callbacks and ticks that wait (the microtask
checkpoint that `node:http` already runs from JavaScript, `drainMicrotasks` of
`hw_exports.bind.ts`), looks at the state again and fires `loadend`. The first version fired
`loadend` one microtask after `load`. That was enough for `await new Promise(...)` and not for
`await once(reader, "load")` of `node:events`, whose listener for `loadend` was then added too
late, and the review found the program that hung. A task of its own for `loadend` would have fixed
that and let a timer of the program run between the two events, where a read that the timer starts
silently takes the `loadend` away. The events of `abort()` are fired inside the call, as in a
browser. The native `setImmediate` is not stopped by the fake timers of `bun test`, so a read
finishes in a test that has stopped the clock. The 50 milliseconds are measured with
`Bun.nanoseconds()`, which those fake timers do stop: under them a read fires `progress` for its
first chunk and for its last.

The tests are written from the cases of the web platform tests for `FileAPI/reading-data-section`
and for the `ProgressEvent` constructor (the results of the four methods, the encodings, the order
of the events with a listener that is only added after the event before it, `abort()` at each
point, the states during each event), plus what is Bun's own: a `Bun.file()` with progress, a blob
whose `stream()` decides the chunks (`progress` at each point, `abort()` in a `progress` listener,
the exact events under fake timers), a file of /proc that says its size is 0, the three errors (a
missing file, a directory, a missing S3 object of a local server), a `File` out of `FormData`,
`once()` of `node:events` and an async function between `load` and `loadend`, the handler
attributes, a process that stays alive while its read waits for a pipe, the globals replaced before
and after they are first read, `require("undici")` without `Event` and `EventTarget`. 44 tests; all
of them fail on bun 1.4.3. Run by hand on the build: JSZip 3.10.1 and PapaParse 5.5.3 with a `File`
from `formData()` (both fail on 1.4.3 as quoted above and both work now), happy-dom 17 (`register()`
and `unregister()` before a read, and two test files of which the first registers), `mock.timers`
of `node:test`, lolex, and a program that uses `FileReader` built with `bun build --compile` and
with `bun build --compile --aot`.

Not done: `FileReaderSync`, which browsers only have in workers (PapaParse asks for it only when
there is no `FileReader`). `isTrusted` of the events is `false`, because they are dispatched from
JavaScript. No promise callback runs between two listeners of one event, as with every
`EventTarget` of Bun. `readAsDataURL()` of a `text/plain` blob says
`data:text/plain;charset=utf-8;base64,...`, because that is what `blob.type` is in Bun; a browser
keeps the type as it was given. `--trim` could not be tried: the debug build has no trim table, so
the rows that say which features the two classes keep in a trimmed executable are written after
upstream's and are not tested.

One fault of upstream turned up on the way. It reproduces on released bun, so it is upstream's to
fix and is not patched in this stack: `Bun.file(path).size` pins the size, and a file that says 0,
like those of /proc, reads as empty afterwards (`const f = Bun.file("/proc/cpuinfo"); f.size; await
f.text()` gives `""` on 1.4.3, and the contents of the file without the `f.size`). A read asks the
blob for its size to know `total`. It asks after it has the stream, so the `FileReader` reads such
a file to its end, and the caller's `BunFile` is pinned all the same.

Rebase notes: three days of upstream, 25 commits, and the largest rebase so far, because
oven-sh/bun#45631 landed: `bun build --compile --aot` compiles TypeScript to machine code ahead of
time. With it came a table of built-ins that every global, method and native binding has to be
declared in, a rule that native code loads an internal module only through
`BUN_REQUIRE_INTERNAL_MODULE`, a check that every runtime flag says what it needs in a trimmed
executable, and a check that every bundler option is classified for the compiler. The other 24
commits removed some 700 `unsafe` blocks across the shell, the test runner, the CLI, the bundler,
the package manager and usockets, which changed the signatures that soup's patches call. 26 of the
62 patches had conflicts, about ten more needed a line or two, no patch was dropped, and each patch
was brought up to date in its own commit:

- Table of built-ins: rows for `lines()` (`Blob.prototype.lines`, and the built-in function of
  `ReadableStream`), `EventSource`, `navigator.locks` and `WebLocks.cpp`, `$isAbortSignal` (which
  `$.signal()` is the first to use), `copyTo` of S3 files, `localStorage` (a global that an option
  adds, like `gc`), and `keyObjectFromCryptoKey` of the crypto binding that `Bun.JWT` reads.
  `Bun.JWT`, `Bun.Queue`, `EventSource`, `navigator.locks` and the watcher of `Bun.build` load their
  module through the new macro. The generator was run on every patch of the stack in turn, so each
  commit passes it.
- `bun build --compile --aot`, and `bun compile`, which is the same: `--alias`, `--global-name`,
  `--legal-comments=linked` and `external`, an import with the `bytes` loader and a call of
  `import.meta.glob()` stop the build with `TS100050: --aot does not support ...`, like
  `--format=iife` already does. The compiler has a front end of its own, which knows nothing of
  them. The one for `import.meta.glob()` is a new diagnostic in the lowering of a call, beside
  upstream's for `ShadowRealm`. `Bun.build({ watch: true, compile: { aot: true } })` throws,
  because such a build does not say which files it read. The docs of each option say so, and
  upstream's table of what `bun compile` does not support has three more rows. Without `--aot` all
  of them work as before.
- Runtime flags: `--watch-path`, `--watch-exclude` and `--localstorage-file` have their rows.
  `--watch-path` needs what `--watch` needs. `bun --aot serve` is refused with a message of its
  own, `bun --check --watch serve` has nothing to check, and `bun test --aot --last-failed` says
  once which files it runs (it is two processes there).
- Redis: the schema now says that a command answers `this` in a transaction and that `multi()`
  answers an object, which is what they do. Upstream's new comparison of the schemas with the
  published types found the difference.
- Shell: the readers and writers are `Rc` now, the AST nodes are handed around as references, and
  the flag parser lends slices. `wc`, `head`, `tail`, `sort`, `uniq`, `for`, `while`, `$((...))`
  and `.kill()` follow. The new task tags (the unpolled read of `wc`, the yield of a loop) are
  released through `release_in!([Shell], ...)`.
- Package manager: the lockfile loader no longer hands out the lockfile it filled, so the merge of
  a conflicted `bun.lock` reports `merged_conflict` on the result alone, and `bun install` gets the
  loader for installs through `PackageManager::load_lockfile_from_cwd_for_install`.
- Smaller ones: the idle time of the event loop reads through `&Loop` and `Cell` fields, `bun
compile` is one more row in the table of commands behind "did you mean", the states of
  `EventSource` are a `const enum` (a new lint wants a constant that two built-in modules declare
  to have one value, and `CLOSED` is 3 in `ws`), `collectCoverageFrom` gets its VM from
  `vm.as_mut()`, cursors set `row_type` where the query object is known, the native function of
  `navigator.locks.request()` no longer asserts what it also checks (upstream now calls every native
  function with no arguments in a debug build), `EventSource`, `FileReader` and `ProgressEvent` are
  in the list of classes with an inspect method, and the docs of `node:sea`, the `bytes` loader and
  `legalComments` link to `/compiler/executables`, where upstream moved that page.

The list above is longer than the conflicts were. A review read the rebased stack against the new
compiler and found nine places where a patch and `--aot` did not know of each other: `--alias` was
silently ignored by `bun compile`, `Bun.JWT` threw for a `CryptoKey` and `localStorage` was
`undefined` in an ahead-of-time executable, `import.meta.glob()` built and then threw at the call,
and five smaller ones. Upstream's own tests of the table (`test/aot/builtins`) found the inspect
methods and the assertion.

After the rebase the whole workspace passes `cargo check`, the debug build links, and these test
files of the stack were run on it and pass: the shell (`bunshell`, `lex`, `parse`, `kill`, the five
builtins, `run-shell`), `bun test` (`coverage`, `parallel`, `test-last-failed`, `expect-poll`,
`fake-timers`, `bun-test`), the bundler (`bundler_iife`, `bundler_loader`, `bundler_comments`,
`bundler_import_meta_glob`, `bun-build-watch`), `EventSource`, Web Locks, Web Storage, `Bun.JWT`,
`Bun.Queue`, `Bun.msgpack`, `Bun.CSV`, `Bun.INI`, `unescapeHTML`, the `bytes` loader, `node:sea`,
`perf_hooks`, `bun serve`, response compression and routes of `Bun.serve`, `bun pm sbom`, `jsr:`,
the merge of `bun.lock`, S3 copy, SQL cursors, Redis, `streams`, `blob`, `console.log`,
`Bun.write`, watch mode. The bun-types tests, the source lints and upstream's checks of the table
against the build (`own-properties`, `module-exports`, `classes-with-inspect-method`,
`native-contract`) pass too. What does not pass here is not the stack: the recursive scans of
`scan.test.ts` time out in the debug build, which walks this checkout with its build directories,
and `semver.test.ts` needs the `semver` package, which this machine's `test/node_modules` did not
have.

Files: `src/js/internal/file_reader.ts` (new), `src/jsc/bindings/FileReaderBinding.cpp` and `.h`
(new), `src/jsc/bindings/ZigGlobalObject.cpp` (the two getters), `src/js/thirdparty/undici.ts`,
`src/codegen/builtins/host/globals.builtins.ts`, `features-web.builtins.ts`,
`unseen-code.builtins.ts` and `classes-with-inspect-method.ts`, `packages/bun-types/globals.d.ts`,
`packages/bun-types/bun.d.ts` (`ProgressEventInit`, `BunProgressEvent`, `BunFileReader`,
`FileReaderEventMap`), `docs/runtime/web-apis.mdx`, `test/js/web/filereader/filereader.test.ts`
(new), `test/integration/bun-types/fixture/globals.ts`.

### 2026-10-31: `globalSetup` and `globalTeardown`, setup that runs once per `bun test` run

`bun test` had no place for code that runs once per run: start the database, the container or the
server that all test files share, and stop it when they are done. What the docs called "Global
Setup and Teardown" is a `--preload` file with `beforeAll` and `afterAll`, and that is once per
run only while all files share one global. With `--isolate` the preload is loaded again for every
file, and with `--parallel` in every worker, where its hooks wrap every file
(`docs/test/parallel.mdx`: "Preload-level `beforeAll`/`afterAll` hooks still wrap every file,
since a worker never knows which file is its last"). With two test files and a preload that logs,
`bun test --preload ./setup.ts` logs one setup and one teardown, and
`bun test --isolate --preload ./setup.ts` logs two of each. Jest has `globalSetup` and
`globalTeardown`, Vitest has `globalSetup`, Node.js has `--test-global-setup`, and Bun's guide for
people who come from Jest ends with "Settings without an equivalent are not supported". Upstream
knows the gap. oven-sh/bun#23066 (closed) reported that a preload's `beforeAll` runs once per test
file, and a comment there from 2026-06-11 reports the same for `bun test --parallel --preload`.
oven-sh/bun#44833 (open, Vitest compatibility) documents `inject()` as a function that always
returns `undefined`, "because `bun test` has no `provide` option or global setup file". For
`node:test`, oven-sh/bun#35404 did the `globalSetupPath` of `run()`. It was closed when it was
folded into oven-sh/bun#35395, which is an open draft. Now:

```toml
# bunfig.toml
[test]
globalSetup = "./test/global-setup.ts"
```

```ts
// test/global-setup.ts
import { $ } from "bun";

export default async function setup() {
  await $`docker compose up --detach --wait`;
  process.env.DATABASE_URL = "postgres://postgres:postgres@localhost:5432/test";

  // once, after the last test file
  return async function teardown() {
    await $`docker compose down --volumes`;
  };
}
```

```sh
bun test              # one setup, the test files, one teardown
bun test --isolate    # the same
bun test --parallel   # the same, and every worker has DATABASE_URL
bun test --global-setup ./test/global-setup.ts --global-teardown ./test/global-teardown.ts
```

What a file can be:

- Vitest's two shapes, with Vitest's rule for which function is the teardown: a default export
  whose teardown is the function it returns, or, without a default export, exports named `setup`
  and `teardown`, where a function that `setup` returns is the teardown only when none is
  exported. Node's names for the two, `globalSetup` and `globalTeardown`, are read as well, so
  the module that `run({ globalSetupPath })` takes is a setup file too.
- Jest's: a default export (`module.exports = async () => {}` too), with the teardown in a file
  of its own that `globalTeardown` names. The two run in one process, so
  `globalThis.__MONGOD__` of the setup file is there in the teardown file, which is how Jest's
  docs pass it.
- Both keys take a path or an array. Setup files run in the order given. Their teardowns run in
  reverse, and then the `globalTeardown` files in order. A path is resolved from the project root
  like a test file on the command line, so `test/setup.ts` and `./test/setup.ts` are the same
  file and `some-preset/setup` is a file of a package. The flags replace the keys, as
  `--test-match` replaces `testMatch`. The functions get no arguments, so a setup of a Jest
  preset that reads `globalConfig` needs a file that calls it with what it reads.

What it promises:

- Once, in every mode: one process, `--isolate`, `--parallel` (with and without `--no-isolate`),
  `--shard`, `--rerun-each`, `--aot`. Nothing is set up when nothing runs: no test file matches,
  a shard has no file, `--dry-run`, a type error under `--check`.
- What the setup starts stays up until the teardown: a `Bun.serve` server, a child process, a
  timer. Under `--isolate` that is the point, because Bun closes every socket, timer and child
  process of the test process between two files.
- What the setup does to `process.env` reaches every test file and every worker: a variable it
  sets, changes or deletes. That is how Jest and Vitest suites hand a URL or a port to their
  tests. `TZ` and the proxy variables take effect, as they do when a test file sets them, and a
  `PATH` it extends finds its programs. Nothing else is shared: a global or a module of the
  setup file is not the one a test file sees, in any mode.
- A setup that throws fails the run before a test file is loaded, with exit code 1. What was set
  up by then is torn down. The `globalTeardown` files do not run, as in Jest and Node.js: they
  are the other half of a setup that completed.
- A teardown that throws fails the run with exit code 1, also when every test passed and when a
  test called `process.exit(0)`, and the other teardowns still run. An error that nothing
  catches in the setup process while the tests run fails the run too, with a message of its own
  (`an error was not caught in the global setup process while the tests ran`): it is printed,
  the run goes on, and the teardown still happens. During the setup such an error fails the
  setup. A teardown that ends with `process.exit(0)`, as one written for Jest may, has finished.
- `bun test` waits for the teardown wherever it ends the run itself: at the end of the run, on
  `--bail`, when a test calls `process.exit()` and when a signal stops the workers of
  `--parallel`. Before it waits it closes what the test files left open, so a server of the
  setup that waits for its clients to leave can close. Neither wait has a time limit, as in
  Jest: a setup may pull images for minutes, and a limit on a teardown leaves behind what it
  was about to remove.
- When the test process is killed (Ctrl-C without `--parallel`, `kill -9`, a crash), nothing
  waits, and on Linux and macOS the teardown runs all the same, on its own. That is more than
  Jest and Vitest do, where the teardown is code of the runner's own process, and it is a best
  effort: not with `--no-orphans`, not on Windows, and a run that is started right away can
  overlap with it.
- Ctrl-C and the other signals of a terminal go to both processes. The setup process ignores
  SIGINT, SIGTERM and SIGHUP for as long as the run lasts and goes by the test process alone:
  when that one ends, the teardown runs (also in the middle of a setup, for the files that had
  completed), and when it handles the signal and goes on, what was set up stays. During the
  teardown a signal ends the setup process.
- `--watch`: every run has its setup and its teardown. A run that a file change interrupts is
  torn down before the next one is set up, the next setup starts from the environment the first
  one started from, and a change to a setup file starts a new run, also when the setup had
  failed. After a setup that failed, a change to a test file does too.
- `node:test`: `run()` starts a `bun test` per file, and those do not set up the `globalSetup`
  of `bunfig.toml` once each. The run is the caller's, so `run({ globalSetupPath })` works now,
  with Node's rules: the exports `globalSetup` and `globalTeardown` of the module, called once in
  the process that called `run()`.

Where it runs decided the design. The three candidates:

- In the test process, before the first file. That is what Jest and Vitest do, and it does not
  work here: between two files of `--isolate`, `swap_global_for_test_isolation` closes every
  socket group, kills every child process and cancels every timer of the process, so a server
  of the setup is gone after the first file. Without `--isolate` the setup would share its
  global and its modules with the test files, and with `--parallel` it would not.
- In the test process, with the files moved into a worker whenever a setup is configured. Then a
  key in `bunfig.toml` changes where `bun test --inspect` attaches, what `process.exit()` in a
  test does and whether the tests see a terminal.
- In a process of its own. That is what this patch does. The setup is the same thing in every
  mode, the test files run where they ran before, and a teardown that outlives the test process
  comes for free. The price is one more `bun` process for a run that has a `globalSetup`, and
  nothing for a run that has none.

How it is built:

- The host. Once the test files are known, `bun test` starts `bun -e` with
  `global-setup-entry.ts`, a script that is embedded in the binary the way the entry of the
  security scanner of `bun install` is. It imports the files, calls their functions, waits, and
  runs the teardowns. Every part of how it is started is a decision:
  - The flags of the run that decide how code is loaded (`--define`, `--loader`,
    `--conditions`, `--tsconfig-override`, the JSX flags and the rest), which are the ones a
    `--parallel` worker gets: `build_worker_argv` is split so that both take them from one
    function. Each is one argument now (`--conditions=test`), because the host has no command
    in front of them and `bun --conditions test -e ...` is a `bun test`.
  - `--no-install`, because a test file installs nothing either, and the `--config` of the run,
    because without it the host read `./bunfig.toml` when the run had named another file.
  - `TZ=Etc/UTC` when the run has no `TZ`: the test files are in UTC then, and a setup that
    seeds dates is in the same zone.
  - Not `BUN_OPTIONS` and not the `BUN_INSPECT` variables, which are meant for the test
    process. The debugger of an editor would otherwise get a second debuggee.
  - The process group of `bun test`, so that a terminal can stop a setup that hangs.
  - The script binds the globals it uses, so `--drop=console` of the run does not take the one
    statement that prints why a setup failed, and it removes itself from `process.execArgv`, so
    a child that a setup starts with `process.execArgv` runs its own program.
- Who starts it. Only the process that owns the run: not a `--parallel` worker, not the process
  that compiles for `--aot`, and not a file of `node:test`'s `run()`, which gets the hidden flag
  `--test-run-child` (it is not in the `process.argv` or `process.execArgv` of the file, and a
  `bun test` that the file starts itself is a run of its own again).
- Two pipes. On its descriptor 3 the host reports: the setup is over, with what it did to
  `process.env`, and later the teardown is over. Descriptor 4 carries one byte, which says that
  the run is going to happen. The host is started before the file watcher and the type check of
  `--check`, and set to work after them, so a type error sets nothing up. After that byte
  nothing is written: `bun test` closes its end to ask for the teardown, and the kernel closes
  it when `bun test` dies, which is why the teardown runs whatever happens to the test process.
  The parent's ends are close-on-exec, so no child of a test holds the host up.
- The waits are blocking reads, under one lock: before the setup has reported there is nothing
  to run, and after the last file there is nothing left. So the patch adds no event-loop state
  to the test process, and `--isolate` has nothing of it to sweep.
- The exit. A teardown may wait for the test process: `net.Server#close` and the shutdown of a
  database wait for their clients, and a test that left a socket open is one. The first version
  waited with the VM alive and hung there, in every mode that runs files in the test process.
  Now `ExitHandler` has a `before_process_exit` hook that `bun test` sets while a host is up.
  With it `global_exit` runs the stop phase of the VM teardown first (step A of `teardown`, as
  `Teardown::MainThreadStop`): script is forbidden and every server, socket and handle that the
  files left open is closed natively. Then it waits for the global teardown, and lets it turn
  an exit code of 0 into 1. That covers the end of a run, `--bail` and `process.exit()`. The
  ways out that do not go through the VM (the abort of the coordinator, an error before a file
  loads) are covered by a pre-exit callback, which runs ahead of the callback `--no-orphans`
  kills the children of the process from.
- The environment. The host takes a copy of `process.env` before the first file and reports the
  difference. `bun test` applies it to the environment of its VM before a test file, a preload
  or a worker exists, and then reads the time zone and the proxy variables of `--isolate` from
  it again (the block of `exec` that did this is a function now).
- `--watch` restarts with `execve`, from the watcher thread, with no hook that could wait. The
  descriptors close, so the old host starts its teardown, and the next run is the same process
  with the old host still its child. It waits for that child before its own setup. Which child
  that is comes through the real environment, as the path of the `--changed` trigger file does
  (`BUN_INTERNAL_TEST_GLOBAL_SETUP_PID`, set before the watcher thread exists). Every run
  reads it, waits, and removes it before its own watcher thread starts, whether or not it has
  a setup of its own. On Windows a restart is a new process, and this is not done there.
- Signals. The end of the control pipe is the only thing that ends the run for the host. It
  ignores SIGINT, SIGTERM and SIGHUP until then, and takes them as any process does during the
  teardown. The first version started the teardown on a signal once the setup was over, which
  tore down under a test process that had handled the signal, and was killed by Ctrl-C during
  the setup with nothing torn down.
- `run({ globalSetupPath })` follows `loadGlobalSetupModule` of oven-sh/bun#35404. It awaits
  nothing when the option is not passed.

A design review ran next to the first version, which is the host process as described and was
pushed first so that it could not get lost. The review weighed the host process against five
other designs (the two above, a second VM on a thread of the test process, a supervisor process
in front of `bun test`, no change) and kept it. It then listed what the first version got wrong,
and all but two of those are fixed here:

- The files of `node:test`'s `run()` each started a host: two setups and two teardowns for two
  files. Hence the owner rule, and `globalSetupPath`.
- The hang described under "The exit", and `process.exit(0)` with a teardown that fails, which
  exited with 0.
- `bun test --check` with a type error ran the setup and the teardown around no test.
- With `BUN_FEATURE_FLAG_NO_ORPHANS=1`, which bun's own CI sets on its sanitizer lanes,
  `--bail`, `process.exit()` and the abort of the coordinator killed the host before it was
  asked for the teardown, because the callback that kills the children ran first.
- A run without a `globalSetup` took the lock of the host once. It takes nothing now.
- Three tests were named for the wait at exit and could not fail without it: the host holds the
  output pipes of the run, so the test that read them waited for the host in any case. They now
  ask for what only a process that waited can do: print that the teardown failed, and exit
  with 1.

Not taken from the review, with the reason:

- A callback before the restart of `--watch` that waits for the teardown, for Windows and for
  `--no-orphans` on Linux, where the kernel ends the host with the thread that started it. It
  was written and it deadlocks: the test process is still running its files then and cannot be
  stopped from the watcher thread, so a teardown that waits for the clients of its server waits
  for a process that waits for it (`setup, test connected, teardown-begin` and nothing more,
  where the plain restart gives `teardown-end, setup, test connected`). So with `--no-orphans`
  on Linux, a run that `--watch` restarts is not torn down, like one that is killed.
- Writing the variables of the setup to the C environment of the test process too. Code that
  reads it natively would then see them without `--parallel` as well: `NODE_EXTRA_CA_CERTS`,
  the time zone of SQLite's `localtime`. Bun does not do that for an assignment to
  `process.env` on POSIX either, the write races with the watcher thread once the setup runs
  after the type check, and under `--watch` the variables would be in the environment of the
  next run. The docs say what a test file sees instead.

A second review then read the diff of that version and ran its own probes against the build. It
kept the design again and raised 31 points about the details. These are fixed here, each with a
test:

- Ctrl-C during the setup killed the host, and nothing that was set up was torn down. A signal
  while the tests ran started the teardown under a test process that had handled the signal and
  went on. Hence the one rule for signals.
- The host installed a package that a setup file imported and was not there, with `--no-install`
  on the run too, and with `--config=ci.toml` it ran the preload of `./bunfig.toml`.
- `bun test --conditions test` made the host a second `bun test`, which ran the test files with
  no setup.
- `--drop=console` removed the statement that prints why a setup failed. A child that a setup
  started with `process.execArgv` was the entry script again and not its own program.
- A setup that left a number in a `process.env` of its own (`{ ...process.env, PORT: 3000 }`)
  crashed the host while it compared the environment, and nothing was torn down. A variable
  that is not enumerable (`BUN_CONFIG_VERBOSE_FETCH`) never reached the test files.
- Without `TZ` the setup ran in the zone of the machine and the test files in UTC. A setup that
  set `TZ` to the empty string got a zone that depended on the mode.
- An error that nothing caught while the tests ran was reported as "the global teardown
  failed", and the same error during the setup passed the run.
- A teardown that ends with `process.exit(0)` failed a run whose tests passed.
- The rule for which function is the teardown was neither Jest's nor Vitest's: a returned
  function replaced an exported `teardown`, and a `teardown` next to a default export ran.
- When the host died in the middle of a run, the error did not say how. It names the exit code
  or the signal now.
- `bun test --watch` with a setup path that does not resolve waited for changes to no file. It
  exits with 1, as a preload that does not resolve does. After a setup that failed, only the
  setup file restarted the run.
- The variable of the `--watch` hand-off stayed in the environment of a run that had no setup of
  its own.
- What the resolver logs about a setup path was printed after the first test file, or not at
  all when the path did not resolve.
- A setup path that contained the placeholder of the teardown list got that list spliced in.
  The script has one placeholder now.
- Untested until now: the proxy variables under `--isolate`, a report that takes more than one
  read of the pipe, the `BUN_INSPECT` variables, `--aot`, a shard without files.

Not taken from the second review, with the reason:

- A time limit on the setup and teardown waits. A setup may pull images for minutes, and a
  teardown that is cut off leaves behind what it was about to remove. Jest has no limit either.
  A setup or a teardown that never finishes holds the run, and the docs say so.
- A signal handler in `bun test` itself, so that Ctrl-C waits for the teardown without
  `--parallel` as well. The run still ends at once there and the teardown runs on its own.
- Ending the run when the host dies in the middle of it. The remaining files run, and fail by
  themselves if they need what is gone.
- Answering the debugger while the setup runs. The test process does not service its inspector
  during the blocking wait, so a client that attaches during a long setup waits for it.
- Watching the modules that a setup file imports. `--watch` has the setup and teardown files
  only, because the test process never loads them.
- The host as a hidden mode of `bun test` with a built-in module, in place of `bun -e`. The
  faults that came from `bun -e` are fixed one by one above. What is left is that `Bun.main` of
  a setup file is `[eval]` in the project root.
- One table in `reload_process` for what a restart hands to the next image, in place of the
  three `setenv` markers that `--watch` features keep (this one, `--changed`, the bake
  plugins). That is a change to three features. What it would fix here: the variable still
  names the host of a run that ended normally, so the next restart calls `waitpid` on a pid
  that is gone, which returns at once unless the test process got a new child with that pid.

The review also marked `ExitHandler::before_process_exit` as examined by none of its findings.
With a host up, `global_exit` ran the whole VM teardown of `BUN_DESTRUCT_VM_ON_EXIT` in release
builds, which bun's CI runs on sanitizer lanes only: after the stop phase it waits for the work
that left the thread, parks the HTTP thread and destroys the JSC VM. By that code a run with a
setup waits at exit for a job on another thread, which every other run abandons. Measured, a
test process of 408 MB took 167 ms longer to exit. Only the stop phase is what the wait needs,
so only that runs now, and the same process exits 24 ms later than without a setup.

For whoever cherry-picks: the review's verdict is that the feature is wanted and that this
commit is cut as the wrong unit for upstream. The hunk of `src/js/node/test.ts`
(`loadGlobalSetupModule` and the two calls in `runFiles`) stands alone and belongs with
oven-sh/bun#35395, which has its own `loadGlobalSetupModule` and its own marker for a `run()`
child (`NODE_TEST_CONTEXT`), where this patch passes `--test-run-child`. oven-sh/bun#44833
touches 13 of the 22 files of this patch, among them `test_command.rs` and `runner.rs`, where
this patch turns the time zone block and the flag list of `build_worker_argv` into functions,
and its `inject()` needs a `provide()` in an argument of the setup function, which this patch
does not pass. oven-sh/bun#41935 forwards `--config` to
the workers of `--parallel` and changes the same flag list. Three choices of this patch are a
maintainer's to make: the teardown after a kill, a setup per run and not per session under
`--watch`, and `--no-orphans` winning over the teardown when a run is killed or restarted.

The tests are 95 cases in `test/cli/test/global-setup.test.ts`, and all of them fail on the
commit before this one. Each of the core ones runs in three modes (one process, `--isolate`,
`--parallel`): once per run, a server and a child process that stay up across three files, the
environment (set, change, delete, `TZ`, `PATH`, a `process.env` that the setup replaces, a proxy,
150 KB of variables), nothing else shared, a setup that throws, a teardown that throws. Then the
shapes and which function is the teardown, the order of several files, the flags, a file of a
package, `--define`, `--drop`, `--conditions test`, `--config`, no install, `process.execArgv`,
`BUN_OPTIONS`, `BUN_INSPECT`, a run with an IPC channel, each error, `--shard`, `--rerun-each`,
`--parallel=1`, `--no-isolate`, `--aot`, `--check` with and without a type error, a socket that
a test leaves open against a server that closes once its clients are gone (at the end of a run,
with `--isolate`, on `--bail`, on `process.exit()`), the waits with and without `--no-orphans`,
`kill -9` of the test process during the tests and during the setup, a signal to the process
group during the setup and during the tests, the `--watch` cases, and `run()` of `node:test`
with and without `globalSetupPath`. The processes tell the test what happened through a local
server, so no test waits for time to pass. The file passes with the environment of bun's
sanitizer lanes too (`BUN_FEATURE_FLAG_NO_ORPHANS=1`, `BUN_DESTRUCT_VM_ON_EXIT=1`). Run by hand:
Ctrl-C in a terminal with and without `--parallel` (once and twice), and a variable of 1 MB.
`cargo check` passes for `x86_64-pc-windows-msvc` and `aarch64-apple-darwin`.

Not done, and known:

- Windows and macOS are type-checked and not run. The pipes and the spawn follow the security
  scanner, which runs there. On Windows the setup process ends with a test process that is
  killed or that `--watch` restarts, so nothing is torn down then, and 13 of the 95 tests are
  skipped there: the ones that kill, signal or restart, and the ones that need `sh` or a unix
  socket.
- Without `--parallel`, Ctrl-C ends the test process at once and the teardown runs on its own,
  so the prompt is back before it is done and a run that is started right away can overlap with
  it. With `--parallel` the coordinator waits.
- Under `--watch` the test process lives on after a run, so a teardown that waits for something
  a test file left open waits until the next change. A teardown that writes to a file that the
  run watches starts a new run.
- `--no-orphans` ends the host with a test process that is killed, and on Linux with one that
  `--watch` restarts. Nothing is torn down then.
- The functions get no arguments: not Jest's two configs, and not Vitest's `provide()` with
  `inject()` on the other side.
- `bun test --inspect` debugs the test process. Nothing attaches a debugger to the setup files.
- The setup process shares the terminal or the pipes of the run, as every child with inherited
  output does. What that does to the flags of a shared pipe was not looked at.
- A variable that Bun reads when it starts (`NO_COLOR`, `NODE_ENV` for JSX) is read before the
  setup in the test process and after it in a worker. A variable that is too large to pass to a
  process (1 MB) reaches the test files of one process and fails the spawn of a worker.
- `--changed` and `--last-failed` decide which files run before the setup is asked for. No test
  runs them with a setup.
- Node's `--test-global-setup` flag has no counterpart.

What it costs, measured on release builds of the commit before this one and of this one:

|                                                                   | without           | with                        |
| ----------------------------------------------------------------- | ----------------- | --------------------------- |
| binary (`size`): text                                             | 138,568,276 bytes | 138,594,925 bytes (+26,649) |
| binary (`size`): data                                             | 118,488 bytes     | 118,624 bytes (+136)        |
| `bun test` of 4 files without a `globalSetup`, median of 40 pairs | 14.419 ms         | 14.072 ms                   |
| the same pairs in the other order                                 | 13.650 ms         | 13.264 ms                   |
| two runs of the same binary, for comparison                       | 13.216 ms         | 13.123 ms                   |
| this patch, without and with `--global-setup ./noop.ts`           | 12.9 ms           | 29.5 ms (+16.5 ms)          |
| the same two with `--parallel=4`                                  | 29.4 ms           | 43.6 ms (+14.2 ms)          |
| the same two with a test process of 408 MB                        | 444.3 ms          | 468.7 ms (+24.4 ms)         |
| peak memory of the host process (`VmHWM`, 5 runs)                 |                   | 39.1 MB                     |
| `TestOptions`, which every bun process has                        | 352 bytes         | 400 bytes                   |
| `DebugOptions`, which every bun process has                       |                   | 16 bytes more               |
| `ExitHandler`, which every VM has                                 | 3 bytes           | 16 bytes                    |

Of the 27 KB, 7,829 bytes are the embedded entry script and 12,448 bytes the twelve symbols of
`GlobalSetup.rs`. A run without a `globalSetup` executes two more flag lookups, two more key
lookups in a `[test]` section, one `getenv` (the hand-off variable of `--watch`) and one
comparison in `exec`: no process, no pipe, no lock and no allocation. A process that is started
with `--config` copies that path once. A `run()` of `node:test` without `globalSetupPath`
awaits nothing more, and gives each file one more argument. System calls and instructions were
not counted: this machine has no `strace`, `perf` or `valgrind`. The two binaries of a
comparison were copied to fresh files right before it. The same bytes started 3.7 ms slower
from a file that had been copied while a build was linking, which is ten times the difference
that the first two rows could show.

One fault of an earlier patch of this stack turned up on the way and is fixed in that patch:
`Bun.Queue` (2026-10-06) read `Bun.randomUUIDv7` and `Bun.sleepSync` while it was being defined,
which put those two keys before `Queue` in `Object.keys(Bun)` from the first read of `Bun.Queue`
on. Upstream's test "reading process.env adds no property to Bun" compares the keys before and
after, and has failed on the stack since oven-sh/bun#45631 added it. The module reads the two
functions on first use now.

Rebase notes: one day of upstream, five commits (the glob walker, hot fields of the checker, cold
paths of lint). No conflicts, nothing dropped, 63 patches before this one. The debug build links.
Upstream got five more commits while this patch was made, among them oven-sh/bun#47316, which
changes 9,195 files. The stack is on 34cbc70fa1 and not on those yet.
Of the stack's tests, the ones this patch could touch were run on it and pass: `parallel`,
`isolation`, `bun-test`, `test-changed`, `test-last-failed`, `test-shard`, `test-randomize`,
`retry-flag`, `rerun-each`, `pass-with-no-tests`, `parallel-startup-failure`,
`path-ignore-patterns`, `concurrent-test-glob`, `node-test`, `queue`, `process` and the four
vendored `test-runner-*` files that call `run()` or validate its options. One test of
`parallel.test.ts` (a worker id per worker) races a 200 ms sleep against the start of a second
worker and failed one run in four on the debug build. The patch changes nothing that it measures.
One test of `process.test.js` expects a `node` of another version than this machine has. The
source lints pass except for two tests that need more than their five seconds on the debug build
and pass on a release build.

Files: `src/runtime/cli/test/GlobalSetup.rs` and `global-setup-entry.ts` (new, with
`global-setup-entry-globals.d.ts`), `src/runtime/cli/test_command.rs` (the two phases of the
start, `apply_environment`), `src/jsc/VirtualMachine.rs` (`ExitHandler::before_process_exit`,
`Teardown::MainThreadStop`),
`src/runtime/cli/test/parallel/runner.rs` (`push_code_loading_argv`), `src/js/node/test.ts`
(`globalSetupPath`, `--test-run-child`), `src/runtime/cli/Arguments.rs`,
`src/options_types/context.rs`, `src/bunfig/bunfig.rs`, `src/bunfig/arguments.rs` (the path that
`--config` named), `src/runtime/cli/mod.rs`,
`docs/test/lifecycle.mdx`, `docs/test/configuration.mdx`, `docs/test/parallel.mdx`,
`docs/runtime/bunfig.mdx`, `docs/runtime/nodejs-compat.mdx`,
`docs/guides/test/migrate-from-jest.mdx`, `docs/snippets/cli/test.mdx`, `completions/bun.zsh`,
`test/cli/test/global-setup.test.ts` (new). And `src/js/internal/queue.ts`, in the commit of
`Bun.Queue`.

### 2026-10-31: `"$VAR"` in Bun Shell is an argument, also when it is empty

This is the feature of the run of 2026-10-24, which pushed its rebase and no feature. It is two
commits: this one and, below it, `Reject an empty path operand in the shell builtins`, which it
needs (see "The commit below").

Bun Shell dropped a word that expands to nothing, and it did that to a word in double quotes too.
POSIX keeps that word. `"$VAR"` is one argument, an empty one when the variable is empty or not
set, and so is `"$(command)"` when the command prints nothing. bash and dash do that, and scripts
are written for it. With the word gone, each of these ran a different command and reported no
error:

```sh
[ -n "$CI" ] || bun run build      # ran `[ -n ]`, which is true, so no build
[ -f "$CONFIG" ] && echo found     # ran `[ -f ]`, which is true, so "found"
git commit -m "$MESSAGE" --amend   # -m took `--amend` as the message
export "$NAME"                     # ran `export`, which prints every exported variable
cd "$DIR" && rm -rf build          # ran `cd`, which goes to the home directory
```

A `package.json` script runs in Bun Shell on Windows and in `sh` elsewhere, so such a line did
one thing on Linux and macOS and another on Windows. Upstream keeps the literal `""` and `''`
since oven-sh/bun#27231, and a quoted substitution that prints only NUL bytes since
oven-sh/bun#46021. Its branch `farm/e0c3d2d4/shell-brace-empty-argv`, which is not merged, does it
for `"$(command)"`. Nothing upstream does it for `"$VAR"`. Now:

```ts
import { $ } from "bun";

await $`EMPTY=; bun -e 'console.log(process.argv.length - 1)' -- "$EMPTY" "$UNSET" "$(true)"`; // 3
await $`EMPTY=; bun -e 'console.log(process.argv.length - 1)' -- $EMPTY $UNSET $(true)`; // 0
await $`[ -n "$UNSET" ] && echo set || echo "not set"`; // not set
```

How it is built:

- Lexer. When a `"` closes a region that held nothing but variables (`"$A"`, `"$A$B"`, `"$1"`),
  the lexer adds a `DoubleQuotedText` token of length zero. The parser already reads that token
  as `SimpleAtom::QuotedEmpty`, which is how `""` became an argument in oven-sh/bun#27231. A
  region with text or a substitution in it gets no token, because text makes the word and the
  substitution has its own flag. The lexer keeps one index for it, `double_quote_start`.
- Expansion. A quoted substitution marks its word as quoted whatever it printed. Until now it
  did so only when the output had a NUL byte in it.
- Command name. A word that expands to `""` where the command name goes fails with
  `bun: command not found: ` and exit code 1, which is what Bun Shell does for any name it cannot
  resolve. Until now the command was skipped with exit code 0, also for the literal `"" args`.
  The last two points follow df0dbd61e8 and daa56265e0 of the branch named above.

What changes for a script that was not broken. This is the list to read before a cherry-pick:

- `"$UNSET" args` ran `args`. It fails now, as in bash and dash. `"" args`, and `${""} args` with
  an empty string from JavaScript, ran nothing and exited 0. They fail too.
- A command gets the empty operand it was written with. `cd "$UNSET"` stays where it is (it went
  to the home directory). `ls "$UNSET"` fails (it listed the cwd). `cat "$UNSET"` fails (it read
  stdin). `exit "$UNSET"` fails with `exit: numeric argument required` (it exited 0).
- `export "$UNSET"` fails with `export: not a valid variable name: ""` and exit code 1. `export`
  skipped an empty argument before, so the literal `export ""` fails now as well, and so does
  `export =value`, which used to put a variable with no name into the environment. The other
  arguments of the same `export` are still exported.
- `~"$UNSET"` is one empty argument (it was no argument). It is not the home directory. Only the
  literal `~""` is that, as before: `rm -rf ~"$SUBDIR"` must not come to mean `rm -rf ~`. The
  same rule makes `~""$UNSET` and `~$UNSET""` an empty argument. They were the home directory.
- In this stack, `for x in "$UNSET"` runs its body once with an empty `x`, as in bash. It did not
  run it at all. No test of this commit uses `for`, because upstream does not have it.
- `{"$A","$A"}` with an empty `A` is one empty argument (it was none, bash has two).
- Not changed: `$VAR` without quotes is no argument and is never split. An assignment such as
  `A="$B"` and a redirect to `"$UNSET"` (an error, `ambiguous redirect`) behave as before.

The commit below. With this change `"$UNSET"` reaches the file builtins as `""`, and on the base
they took `""` for the cwd: `touch ""` exited 0 and set the timestamps of the cwd, `mkdir -p ""`
exited 0, `cp f ""` exited 0, and `rm ""` in `/tmp` refused to remove `/tmp`. On Windows it is
worse, according to the branch it comes from: `rm -r ""` empties the cwd, because the emulation
of `unlinkat` takes an empty name for the directory itself. Before this change, a script with
`rm -rf "$UNSET"` ran `rm -rf` with nothing to remove. With this change and without the guard it
would empty the cwd on Windows. The guard commit makes an empty operand fail with ENOENT in `rm`,
`mv`, `cp`, `mkdir`, `touch` and in `shell_openat`, which `ls`, `cat`, `wc`, `head`, `tail`,
`sort` and `uniq` open their files with. It is the diff of upstream's branch
`farm/88acb2b4/shell-touch-mkdir-empty-operand`, which is not merged, applied to today's code,
with its tests. `shell_statat` and `shell_lstatat` are newer than that branch and get the same
check, because `ls` now asks them about an operand that did not open. It is a commit of its own so
that it drops out of the stack cleanly when upstream merges that branch. Do not take the commit
above it without it.

Checked against bash 5.2: 61 one-line scripts (a word with `"$A"` in every position, next to
text, other quotes, substitutions and braces, as a command name, and as the operand of `[`, `cd`,
`export` and the file builtins) ran in both shells and were compared on stdout and on success or
failure. Released bun 1.4.3 agrees with bash on 25 of them (two of its misses are `$(( ))`, which
it does not have), this build on 57. The four that are left: `"$(printf ' ')"` is `""` (Bun Shell
trims blanks at the end of a substitution, bash only newlines), `~"$UNSET"` and `~$UNSET` are `~`
in bash, and `{"$A",y}` loses its empty alternative (upstream's branch above works on that one).

Tests: 21 in `bunshell.test.ts` (the arguments a child process gets, the positional parameters of
a `.bun.sh` file, `cd`, the tilde, `export`, `[` on POSIX, the empty command name), of which 18
fail on the base and 3 are controls that pass on both. One new lexer test of 12 inputs, and three
lexer snapshots get the new token. One `"$UNSET_VARIABLE"` row for each of `touch`, `mkdir -p`,
`rm -r`, `rm -rf`, `mv`, `cp -R` and `ls`. The guard commit has 29 tests of its own in
`test/js/bun/shell/commands/`: 17 fail on the base on Linux, and 12 cover what is only wrong on
Windows and pass on both. On the debug build the shell tests pass: `bunshell.test.ts` 698,
`commands/` with `lex`, `parse` and `17294` 475, the 24 other files of `test/js/bun/shell` 342,
and `run-shell`, `shell-keepalive`, `22650` and `23316`. `leak.test.ts` and `shell-load.test.ts`
were not run, they need more than their time limits on a debug build. The guard commit was also
built and tested alone (`commands/` 378, `bunshell.test.ts` 677, no failure). The source lints
pass except for the two tests that need more than five seconds on the debug build and pass on the
release build.

Not run on Windows, neither commit. `cargo check --workspace` for `x86_64-pc-windows-msvc`
passes, and that is the only check of that target. That `rm -rf "$UNSET"` removes nothing was
tested on Linux x64 only. Before a cherry-pick, run `rm -rf`, `rm -r`, `ls`, `mv`, `cp -R` and
`touch` with `"$UNSET"` in a scratch directory on Windows. The system layer there still takes an
empty name for the directory itself, so the guard is the only thing between `rm` and the cwd. In
`rm` one of five unlink and rmdir calls has the check, and the other four are only reached after
it. Upstream's branch `farm/37b725e0/windows-empty-path-enoent`, not merged, moves the check down
into that layer.

Not in this patch: `"${VAR}"`, `$?`, `$#` and `$@`, which Bun Shell does not expand at all
(upstream's branch `farm/0377cbbb/shell-special-params` adds the first three). When they get
tokens of their own, those tokens belong in the check at the closing quote, next to `Var` and
`VarArgv`. A backslash and a newline in double quotes. The empty alternative at the front of a
brace expansion, which is still dropped. Exit code 127 for a command that is not found (Bun Shell
uses 1 for every name). An error message of the shell itself that a `2>` of the command does not
redirect, which is true for every name that is not found.

What the run of 2026-10-24 wrote first was a `test` and `[` builtin, so that `[ -f file ]` works
in a `package.json` script on Windows. It was not shipped, for three reasons that a later try has
to solve:

- Its parser followed bash's `test.c` function by function and carried nine of its messages.
  bash is GPL and bun is MIT. A builtin for this stack has to be written from the text of POSIX,
  with a structure and messages of its own. The same question is open for
  `src/shell_parser/arith.rs` (2026-10-27), which its commit calls a port of bash's `expr.c`,
  and, far smaller, for the one message `[[: x: integer expression expected` (2026-08-20). A
  person has to decide that before either is taken upstream.
- Without the change of this entry it would have made things worse: `[ -n "$UNSET" ]` took the
  wrong branch with no error, and on Windows it would have done that in place of "command not
  found".
- `[ "${A}" = x ]` and `[ $? -eq 0 ]` are common, and Bun Shell expands neither.

What a second version should do: share one evaluator with `[[ ]]`. Check access with
`faccessat` relative to the cwd of the shell, not of the process. Answer `-t` from what the
shell's writer and reader hold, and say false when the output is captured. Refuse `-ef` when an
inode is 0, as `cp` does. Read a trailing `-X` as a string. Keep `for`, `while`, `until` and
`head` out of its tests and docs, because upstream does not have them. Put bash's exit codes in a
table in the test file and not in a run of bash at test time. Say in the docs that `! [ ... ]`
is not negation in Bun Shell. And say why it is a builtin on POSIX too: one answer on every
platform, and no `[` that a package put into `node_modules/.bin`.

Four things turned up on the way. `rm`, `mv` and the builtin `cat` stop at the first operand
that fails, for any reason, where POSIX goes on with the others. For `rm` that is more than a
missing line of output: on bun 1.4.3, `rm -r dir missing` left `dir` half deleted in 9 of 20 runs,
whole in 6 and gone in 5, because the error of one operand stops the walk of the other wherever
it is. That is upstream's code and a bug of its own, which this stack does not patch. So the
other operands of a command with an empty one are processed by `mkdir`, `touch` and `cp`, and by
`rm`, `mv` and `cat` as far as they would be next to any operand that does not exist. `rm -fv ""`
prints an empty line, as `rm -fv missing` prints `missing`. Released bun 1.4.3 crashes on
`cp -R "" out` with the builtin `cp`, which is the default on Windows (seen on Linux with the
builtin switched on): it copies the cwd into itself until the process gets a segmentation fault.
Upstream's main already refuses that copy. `export "$NAME"` with no such variable printed every
exported variable to stdout, which in CI is the log. This patch ends that. And
`test/js/bun/shell/file-io.test.ts` leaves `pwd_output.txt` and `append_output.txt` in the
directory the tests run from.

Rebase notes. This commit did no rebase of the stack. It went on top of the stack of the run of
2026-10-31, 64 patches on oven-sh/bun 34cbc70fa1. That run amended its commit while these two
were tested, so they were moved onto the amended commit, with no conflict, and the build and the
shell tests were run again there. Upstream has five commits since that base, which wait for the
next sync. What was never written down is the rebase of 2026-10-24: seven commits of upstream up
to 179664ea89, among them oven-sh/bun#46540, which removed `#[bun_jsc::host_fn]`, `$rust`,
`$newRustFunction` and the callback tables in favor of `*.bind.ts` schemas, oven-sh/bun#46641,
which moved the sinks to schemas, and oven-sh/bun#46690, a WebKit upgrade. 14 of the 60 patches
stopped the rebase, 2 more used an API that was gone, and none was dropped. Seven patches moved
their native functions into schemas: `expect.poll()` (`dontCountAsAssertion` in
`expect.bind.ts`), `addSnapshotSerializer`
(`snapshot_serializer.bind.ts`, new), `--watch-path` (`watch_path.bind.ts`, new),
`Bun.build({ watch })` (`buildForWatch` in `JSBundler.bind.ts`), `Bun.unescapeHTML()`
(`unescape_html.bind.ts`, new), `eventLoopUtilization()` (`node_perf_hooks_binding.bind.ts`, new)
and the async fake timers (four `*Async` rows and `FakeTimersInternals.bind.ts`, new). The other
nine were small: the JSON reporter, the `append` option and `Bun.INI` followed a changed
signature, and the rest were lines next to lines (the imports of `Bun.semver`, `BunObject.cpp`
for CSV and msgpack, the subspaces of Web Storage, the types table for `node:sea`). The stack
built on the first try, and the tests of the ported patches passed.

Files: `src/shell_parser/parse.rs` (`double_quote_start`, the token at the closing quote,
`Atom::has_expansion`), `src/runtime/shell/states/Expansion.rs` (the quoted substitution, the
tilde), `src/runtime/shell/states/Cmd.rs` (the empty command name),
`src/runtime/shell/builtin/export.rs`, `docs/runtime/shell.mdx`,
`test/js/bun/shell/bunshell.test.ts`, `test/js/bun/shell/lex.test.ts`, and one row each in the six
test files of the guard. The guard commit: `src/runtime/shell/interpreter.rs`
(`reject_empty_path`, `shell_openat`, `shell_statat`, `shell_lstatat`),
`src/runtime/shell/builtin/rm.rs`, `mv.rs`, `cp.rs`, `mkdir.rs`, `touch.rs`, and
`test/js/bun/shell/commands/rm.test.ts`, `mv.test.ts`, `cp.test.ts`, `mkdir.test.ts`,
`touch.test.ts`, `ls.test.ts`.

### 2026-11-01: `devEngines` in package.json

`devEngines` is the field of package.json for the tools a project is developed with: the package
manager, the runtime, the operating system, the CPU and the libc. npm checks it before
`npm install` and `npm run` since 10.9, and pnpm reads its `runtime` and `packageManager`. bun read
none of it (oven-sh/bun#26512, 22 upvotes). A project could not say "this is installed with pnpm"
or "this needs bun 1.3" in the field the other tools already honor, and `bun install` in an npm or
pnpm project wrote a `bun.lock` next to the lockfile of that project without a word. Now
`bun install` (with `add`, `remove`, `update`, `link` and `ci`, everything that installs) and
`bun run <script>` check the field, in the two places where the `engines.bun` check of 2026-08-27
runs:

```json
{
  "devEngines": {
    "packageManager": { "name": "bun", "version": ">=1.3.0" },
    "runtime": [
      { "name": "bun", "version": ">=1.3.0" },
      { "name": "node", "version": ">=22" }
    ],
    "os": { "name": "linux", "onFail": "warn" }
  }
}
```

```
error: this project requires pnpm >=9 as its package manager, but bun 1.4.4 is running
note: "devEngines.packageManager" in /home/me/my-app/package.json sets the requirement
```

The rules are the ones of npm, read from `lib/dev-engines.js` of `npm-install-checks`:

- The keys are `packageManager`, `runtime`, `os`, `cpu` and `libc`. Each holds one requirement or
  an array of them, one requirement that is met is enough, and `[]` requires nothing.
- A requirement is `{ name, version?, onFail? }`. `name` is compared as text: with `bun` for the
  first two keys, with `process.platform`, `process.arch`, and `glibc` or `musl` for the others.
  `version` is a semver range. A value that npm does not take for a range (`latest`,
  `>=1 && <2`) is compared as text, and a value that is the same text is always met. For `os`
  the version is `os.release()`.
- `onFail` of the last requirement of a key decides what happens when none is met. `"error"`, the
  default, ends the command with exit code 1, after every key is reported. `"warn"` prints the
  same lines and goes on. `"ignore"` prints nothing. `"download"` is read as `"error"`.
- A `devEngines` that is not an object, a key that is neither an object nor an array of objects, a
  requirement with no `name` or with a `name`, `version` or `onFail` that is not a string, and an
  `onFail` that is none of the four values are errors, whatever `onFail` says.

Where bun differs from npm. This is the list to read before a cherry-pick:

- `runtime`. The entry of 2026-08-27 left `devEngines` out because of one question: what does
  `"name": "node"` mean to bun? npm takes the runtime to be the `node` that runs npm. bun is a
  runtime and a package manager, and a project that runs on Node.js and installs with bun is
  common. bun cannot tell which runtime a script is going to start. So it holds itself to the
  entries that name `bun`: a `runtime` that names only other runtimes is not checked, and with an
  entry for `bun` the running bun has to meet one of those. `bun --bun run` is the exception. It
  makes bun the `node` of every script, so there all entries count and `{ "name": "node" }` fails.
  pnpm 11 goes another way: it compares every runtime that the field names with the one it finds
  on the system. bun starts no process for this check.
- `bun run <script>` checks `packageManager` too, as `npm run` does, and as pnpm refuses to work
  in a project that names another package manager. A project that names only `pnpm` no longer runs
  its scripts with `bun run`, unless it says `"onFail": "warn"`. This is the strictest part of the
  change. If it is too strict for bun, the check of that one key can be left to the commands that
  install: `enforce_dev_engines` takes a flag for the one difference between its two callers
  already.
- The version of `os` is the three numbers of `os.release()`. npm hands the whole string to
  semver, where the release of an Ubuntu kernel, `6.8.0-85-generic`, is a prerelease and is outside
  `>=6`. The whole string is still met by the same text, as in npm.
- Keys of `devEngines` and properties of a requirement that bun does not know are skipped. npm
  throws on them. A package.json that is written for a later form of the field still installs.
- A `version` on `cpu` or `libc`, and a `libc` on a system that is not Linux, are a requirement
  that is not met. npm throws, because it cannot find what to compare with.
- npm turns the error into a warning with `--force`. `bun install --force` means something else,
  so the way around the check is `--ignore-engines`, the flag that yarn has for it. Upstream
  accepts that flag and does nothing with it. Here it skips `devEngines` and `engines.bun` for the
  commands that install (`Do::CHECK_ENGINES`, next to the flag that `--ignore-scripts` clears),
  and its row is gone from the table of npm flags in the docs. `bun run` has no such flag.

What is checked where, as for `engines.bun`: `bun install` reads the package.json of the workspace
root, from whichever package it runs in, before it resolves or writes anything, so a failing
`bun add` leaves package.json as it was. `bun run` reads the package.json the script comes from,
which in a workspace package is not the root. With `--filter`, `--workspaces`, `--parallel` and
`--sequential` it reads the package.json of every package that has a script to run, before the
first script starts. Running a file (`bun ./file.ts`), `bun test`, `bunx` and the lifecycle
scripts of an install check nothing, and the `devEngines` of a dependency is never read.

The commit needs the one of 2026-08-27 (`Check engines.bun in the root package.json`): it uses
the module and the call sites of that commit. The parsed form of the field and its parser are
in `bun_install_types::dev_engines`, below the resolver and `bun install`, because the two read
the file in different parses: the resolver keeps the result in `PackageJSON` for the project's own
package.json only (with `scripts` and `engines`), and an error of the shape is reported when a
script runs, not when the file is read. `bun_install::engines::enforce_dev_engines` compares and
prints. `check_bun_range` is now `check_range` with the version as an argument, and it drops what
follows the three numbers of that version, which changes nothing for the version of bun.

A review of the diff before the commit found one bug: a `version` that is the release of the
kernel itself, `6.8.0-85-generic`, was not met, because the comparison of exact versions looks at
the prerelease that the range check had just dropped. The same review led to the strict reading
of ranges, to a `cpu` or `libc` with a version never being met (it was compared with `0.0.0`),
and to `--ignore-engines`.

Tests: 26 in `bun-install.test.ts` and 19 in `bun-run.test.ts`. On the release build of upstream
22 and 16 of them fail, and 4 and 3 are controls that pass on both (a field that is met, unknown
keys, `--ignore-engines`, a file). They cover every key, the array forms, the three `onFail`
values and `"download"`, the last-requirement rule, the runtime rule with and without `--bun`,
the release of the kernel as a version, the order of the report, every error of the shape, the
workspace root, `bun add` leaving package.json alone, and the four flags that run the scripts of
several packages or several scripts of one. `cargo check --workspace` passes for
`x86_64-pc-windows-msvc` and `aarch64-apple-darwin`, and that is the only check of those
targets: the Windows branch of `os_release` has not run.

Two fixes went into the commit of 2026-08-27 on the way.

- Its check missed the scripts that `bun run --filter`, `--workspaces`, `--parallel` and
  `--sequential` start. Those are collected in `filter_run.rs` and `multi_run.rs` and never reach
  the lookup that had the check, so `bun run --filter '*' build` ran on a bun outside
  `engines.bun`. The check is now one function, `RunCommand::enforce_engines`, which the three
  places call, and this commit adds `devEngines` to it. Eight tests for `engines.bun` with those
  flags are in that commit.
- Its install tests passed their output through `normalizeBunSnapshot`, which replaces
  `Bun.version`. On a release build that is the bare version, so the expected line
  `bun 1.4.4 is running` could not match there. The tests passed on the debug build only, where
  `Bun.version` ends in `-debug`. They now replace the directory alone.

Not in this patch: downloading a runtime for `"onFail": "download"`, a check of the `node` on
`PATH` against a `runtime` entry for `node`, `bunx`, and the root package.json for a `bun run` in
a workspace package. `bun run` makes bun the `node` of a script also when no `node` is installed,
and only `--bun` (or `run.bun` in bunfig.toml) counts as bun being the runtime. The scripts that
`bun publish`, `bun pm pack` and `bun pm version` run are not checked, for either field. The
`packageManager` field of corepack (`"packageManager": "pnpm@9.1.0"`) is still not read. The
shell completions do not list `--ignore-engines`.

Rebase notes. 62 patches onto oven-sh/bun 3f3a9ff87c, which is 15 commits after the base of
2026-10-31. One of them is oven-sh/bun#44833, Vitest compatibility for `bun test`: 582 files,
among them a new `"vitest"` module, the failure of a test on its sequence and not on the reporter,
new worker frames for `--parallel`, and `import.meta.glob`. Four patches are dropped because that
pull request has what they added (see [Dropped](#dropped)): `expect.poll()`,
`expect.addSnapshotSerializer()`, the async fake timers and `import.meta.glob()`. 14 of the other
62 stopped the rebase:

- `bun test --reporter=json`, 12 files. Upstream now keeps the failure of a test on its
  `ExecutionSequence`, with the failures of earlier attempts, and reports an error outside of any
  test to the JUnit reporter as a test case named `(unhandled error)`
  (`CommandLineReporter::record_unhandled_error`). The patch had a slot of its own on the reporter
  for such errors and a trailer on the `FileDone` frame of a worker. Both are gone. The JSON
  reporter takes upstream's report: `TestCaseReport` has a flag, `unhandled`, which is on the
  `TestDone` frame next to the column, and the reporter turns a flagged report into the `message`
  of its file, so the document is what it was. The coordinator's stand-ins for a file that a
  worker did not finish (`(worker crashed)`, `(aborted)`, `(interrupted)`) carry the flag too. The
  texts for a timeout and for `.failing()` come from upstream's `TestFailure::from_result`.
- `globalSetup`, 7 files. `build_worker_argv` was split by the patch into the flags every child
  gets and the flags of a worker, and upstream added flags to both halves and a second return
  value. `apply_environment` sets the time zone of the isolation state always, as upstream now
  does.
- `collectCoverageFrom`, 5 files. The converter of `CodeCoverage.rs` takes the source map from
  its caller since this patch, and upstream's counts of compiled code (`bun test --aot
--coverage`) read the saved map inside it. The compiled half asks the saved map itself now. The
  coordinator has no list of crashed files any more, so it has a flag, `worker_crashed`.
- `bun test --last-failed`, 3 files. A crashed worker is recorded in `account_crash`, where
  `mark_crashed` was, and a file that fails to load and bails out is recorded before the bail.
- `bun test --dry-run`, 6 files: lines next to new lines, the `Pending` arm of the JUnit
  reporter in upstream's new `match`, and one arm for `ScopeMode::Fails`.
- `performance.eventLoopUtilization()`: `perf_hooks.ts` no longer destructures `globalThis`.
- Web Storage: `node_process.rs` (two functions side by side) and a types fixture that still had
  the lines of the dropped `import.meta.glob`.
- The rest are one or two lines each: the bytes loader (`bun.d.ts`, `hmr-module.ts`),
  `globalName`, `legalComments` and `alias` (the destructuring list in `bundler/aot/options.rs`),
  `--watch-path`, `testMatch` (docs), the HTML coverage reporter (an import).

Three more things showed after the rebase. `internal/build_watcher.ts` of `Bun.build({ watch })`
destructured `setTimeout` from `globalThis`, which the builtins bundler of upstream now refuses.
The bare names are what it asks for, and they are the timers that fake timers do not replace.
`collectCoverageFrom` builds a `ParseOptions`, which has a new field, `is_test_entry_point`. And
`cargo fmt` wanted one `match` of the JSON reporter on more lines. Each fix is in the commit of
its patch.

The stack built on the third try, after those fixes. On the debug build the test files of the
patches that stopped the rebase pass: `bun-test.test.ts` (274, with the dry run, the JSON reporter
and `testMatch`), `parallel.test.ts` (58), `test-last-failed.test.ts` (8), `coverage.test.ts`
(78), `global-setup.test.ts` (95), upstream's `junit.test.js` (36), `bytes-loader.test.ts` (6),
`bundler_loader.test.ts` (73), `perf_hooks.test.ts` (29), `bun-build-watch.test.ts` (37),
`storage.test.ts` (36) and its Web Platform Tests (22), `bundler_iife.test.ts` (59),
`bundler_comments.test.ts` (76), `bun-build-api.test.ts` (98), `watch.test.ts` (29) and
`hot.test.ts` (27). 41 more files of patches that merged without a conflict were run and pass
whole, among them `bun-install.test.ts` (802), `bun-run.test.ts` (351), `semver.test.ts` (484),
`streams.test.js` (753), `bun-pack.test.ts` (393), `filter-workspace.test.ts` (179),
`msgpack.test.ts` (228), `bundler_edgecase.test.ts` (214), the shell builtins, `jsr`, the S3 copy
and metadata files, the cursors of `Bun.SQL` and `valkey.test.ts`. What fails is a test of
upstream that runs into its time limit on the debug build: 14 of 414 in
`module-graph-isolation.test.ts` and 33 of 113 in `test-environment.test.ts`, which start debug
processes, three `--compile` tests of `bundler/cli.test.ts`, and one test each in
`bun-test.test.ts`, `bun-build-api.test.ts`, `bun-write.test.js`, `esbuild/default.test.ts` and
`glob/scan.test.ts`. The three MySQL tests of `sql-debug.test.ts` need a login that the MariaDB of
this machine refuses, and their PostgreSQL halves pass. A test file with the comment for the
`happy-dom` environment was run by hand: upstream's DOM and the `localStorage` of this stack work
in one file.
The source lints pass on the release build (199), and on the debug build except for the two tests
that need more than five seconds there. `bun-types.test.ts` passes (30), its bindgen test with the
engine's generators taken from the build cache, which is what the workflow downloads.

Files: `src/install_types/dev_engines.rs` (new), `src/install_types/lib.rs`,
`src/install/engines.rs`, `src/install/lockfile/Package.rs`,
`src/install/PackageManager/CommandLineArguments.rs`,
`src/install/PackageManager/PackageManagerOptions.rs`, `src/resolver/package_json.rs`,
`src/runtime/cli/run_command.rs`, `src/runtime/cli/filter_run.rs`, `src/runtime/cli/multi_run.rs`,
`docs/pm/cli/install.mdx`, `docs/runtime/index.mdx`, `test/cli/install/bun-install.test.ts`,
`test/cli/install/bun-run.test.ts`.

### 2026-11-02: `Bun.password.needsRehash()`, and a `secret` for argon2

`Bun.password` hashes and verifies, and that was all of it. Two things that a login needs next
were asked for in 2024 (oven-sh/bun#9119 and oven-sh/bun#9654), and neither has a pull request
upstream. The source says why they were left out: "we don't support the other options right now,
but can add them later if someone asks" on the costs of argon2, and "This is purposely simple
because nobody asked to make it more complicated" on `hash`. Somebody asked.

The first is a way to raise the costs of the hashes in a table. Costs that are safe today are too
low some years from now, the default of `Bun.password.hash()` can move with them, and a password
can only be hashed again while its owner logs in. PHP has `password_needs_rehash()` for that
moment. Without it a program takes the PHC string apart by hand. The second is the secret of
argon2, the secret value `K` of RFC 9106, which most people call a pepper: a key that the hash
depends on and does not contain, so a copy of the table is not enough to test guesses against.
`node-argon2` and `crypto.argon2()` take one. `Bun.password` always hashed with none.

```ts
const secret = process.env.PASSWORD_SECRET; // a string or a buffer, kept outside of the database
if (!secret) throw new Error("PASSWORD_SECRET is not set");
const options = {
  algorithm: "argon2id",
  memoryCost: 65536,
  timeCost: 3,
  secret,
} as const;

if (await Bun.password.verify(input, user.hash, { secret })) {
  if (Bun.password.needsRehash(user.hash, options)) {
    user.hash = await Bun.password.hash(input, options);
  }
  // the password is right
}
```

The rules of `secret`:

- `hash()` and `hashSync()` take it in the options of the three argon2 algorithms. A string is its
  UTF-8 bytes, and a typed array, a `DataView`, an `ArrayBuffer` or a `SharedArrayBuffer` is the
  bytes that it covers. `undefined` and `null` are no secret. An empty secret throws
  `secret must not be empty`, as an empty password does.
- `verify()` and `verifySync()` take it in their third argument. That argument was the name of an
  algorithm. It is now that name, or an object with `algorithm` and `secret`, both optional. A hash
  with a secret verifies with that secret only, and a hash without one verifies without one only.
- bcrypt has no secret. `hash()` throws `secret is not supported by bcrypt, only by argon2` for
  bcrypt with a secret, and so does `verify()`, when the options name bcrypt and when the hash is a
  bcrypt hash. The first draft verified a bcrypt hash without the secret, so that one call could
  take both kinds of hash of a table that moves to argon2. The review of the diff (below) called
  that a downgrade: whoever can write a bcrypt hash into the table logs in without the secret. A
  program with both kinds of hash has to say so itself, and the docs show how.
- The secret is not in the hash and nothing in the hash says that there is one. The string has the
  form and the length that it had.

The rules of `needsRehash(hash, options)`:

- The second argument is the second argument of `hash()`, with the same default and the same
  errors: nothing, the name of an algorithm, or the options.
- It is `true` when the hash is of another algorithm, and when a cost is another, higher or lower:
  `m`, `t` and `p` of argon2 against `memoryCost`, `timeCost` and the 1 that `hash()` always uses
  for the parallelism, and the cost of bcrypt against `cost`. It is `false` for every hash that
  `hash()` returns for the same options.
- It is `true` for a string that does not have the form of a hash. It reads the forms that
  `verify()` reads with no algorithm named: argon2 with `v=19` or with no version, `$2a$`, `$2b$`,
  `$2x$` and `$2y$`, and bcrypt in the PHC format. `$Argon2id$`, a spelling that rust-argon2
  decodes and that `verify()` takes only when it is told the algorithm, is not one of them, so
  such a hash gets a new one.
- It computes no hash, so it is synchronous, and a cost of four billion in the string costs
  nothing. It does not decode the salt or the digest, and it cannot tell which secret a hash has.

What changes for a program that does not use either. This is the list to read before a
cherry-pick:

- An options object that had a `secret` key did nothing with it. It now makes a hash with that
  secret, and bcrypt with that key throws.
- The third argument of `verify()` took a string and threw a `TypeError` for the rest. A plain
  object is now the options, so `verify(password, hash, {})` verifies. An array, a buffer, a
  function and a primitive still throw, with one message:
  `Expected algorithm to be a string or an object for 'verify'.` A buffer there is a secret in the
  wrong place, and a function is the callback of `bcrypt.compare()`. `verify.length` is 2 as it
  was. A `String` object is still a name.
- One assertion of the existing test is gone: `verify(placeholder, "$", { toString() { .. } })`
  was expected to throw because an object is not a name. It still threw, but because `"$"` is not
  a hash. The new test for the third argument has the object with a real hash.
- Nothing else. Without a secret the code passes an empty slice where it had an empty slice. The
  job of `hash()` and of `verify()` holds one more `Option<Box<[u8]>>`, and a call with an options
  object reads one more property.

The secret goes to rust-argon2 as `Config::secret` for a hash and through `verify_encoded_ext` for
a verification, which is the function that `verify_encoded` already called with an empty secret.
No dependency is added. `hash()` and `verify()` run on another thread, so they copy the secret as
they copy the password: into memory that is zeroed before it is freed. `needsRehash` reads the
costs with two small parsers in `pwhash.rs`, next to the decoders that they have to agree with,
because rust-argon2 keeps its decoder private.

A review of the diff before the commit, in four passes with different questions, found these.
Each is fixed and has a test:

- `verify()` with a secret and a bcrypt hash: see above.
- `verify(password, hash, new String("bcrypt"))` read the `String` object as empty options, where
  upstream reads it as the name.
- A buffer or a function as the third argument of `verify()` was read as empty options too. The
  call returned a promise, and the callback of a program that was ported from `bcrypt` never ran.
- `needsRehash` was `false` for a bcrypt hash in the PHC format with more `$` segments behind it,
  which `verify()` refuses.
- A string secret that is not ASCII and is longer than 128 bytes left its UTF-8 in freed memory:
  the binding converted it into a buffer of its own before the copy. A scan of the memory of the
  process after the calls now finds no copy on the heap, of a string secret or of a buffer.
- The error for a wrong type named a type of the schema, as in
  `PasswordVerifyOptions must be an object`. The docs example read the secret from an environment
  variable and hashed with no secret when the variable was not set.

The review also ran the first draft of `needsRehash` against a model of the two decoders on 22
million strings and on 155,000 mutations of real hashes, with no crash and no report of the
sanitizer, and compared the third argument of `verify()` with bun 1.4.3 on 686 calls. The
differences that it found and that are left are in the list of what is not done. The same
programs ran again on a release build of the patch: 900,000 strings against the model, where the
patch now differs only by refusing more, and 160,000 mutations, where no hash that `verify()`
takes with no algorithm named needs a new hash for its own options.

Tests: 21 new ones in `password.test.ts`, 98 pass on the debug build with the 77 that were there.
All 21 fail on the release build of upstream. On a release build of the patch the file passes
whole (106), with the two leak tests and the default costs that a debug build skips. The three
stored hashes with a secret were checked against an implementation that shares no code with this
one: Node.js 26.3.0 computes argon2 with OpenSSL, and `crypto.argon2Sync()` there gives each tag
from its salt with the secret, and another tag without it. A second test does the same comparison
with Bun's own `crypto.argon2Sync()` for a fresh hash. The tests pin the message and the code of
every error, and that `verify()` throws the errors of its arguments before it returns a promise.

Other checks. A loop of 360,000 synchronous calls and 160,000 jobs with secrets of 4 KiB grows
the resident memory of a release build by 0.2 MB. An executable of `bun build --compile --aot`
answers 18 calls, six of them errors, as the interpreter does. Each code block of the docs ran as
it is written. `bun-types.test.ts` passes (30), the source lints pass on the release build of
upstream (199), and `argon2.test.ts` of `node:crypto` and `bindgen.test.ts` pass on the debug
build (280).

Not in this patch: the associated data of argon2 and a choice of parallelism, which nobody asked
for. `needsRehash` does not apply the limits that `verify()` has for the costs in a hash (`m` up to
4 GiB, `t` up to 65536): `hash()` makes such hashes today and oven-sh/bun#33865 is the upstream
change for that. It says `false` for a string with the form of a hash whose salt or digest does
not decode. A `Map` or a `Date` as the third argument of `verify()` is still read as options with
nothing in them. The types do not list `null` and `DataView` for `secret`, as they do not for the
password. There is no way to find the hashes that were made with an old secret: a program that
changes its secret keeps that in a column of its own.

Rebase notes. 63 patches onto oven-sh/bun 271b65ec60, which is one commit after the base of
2026-11-01 (the Prisma guides of the docs). No conflict.

Files: `src/runtime/crypto/PasswordObject.rs`, `src/runtime/crypto/PasswordObject.bind.ts`,
`src/runtime/crypto/pwhash.rs`, `packages/bun-types/bun.d.ts` (`Password.Argon2Algorithm.secret`,
`Password.VerifyOptions`, `needsRehash`), `docs/runtime/hashing.mdx`,
`test/js/bun/util/password.test.ts`, `test/integration/bun-types/fixture/hashing.ts`.

### 2026-11-03: `Bun.camelCase()` and seven more case functions

oven-sh/bun#15087 is a tracking issue of 2024, opened by the project lead: eight functions on the
`Bun` object that write a name in another convention, "like `change-case`". It is still open. A
contributor's pull request (oven-sh/bun#15097) closed with its Unicode handling unfinished. Ciro
Spaciari wrote it twice in one day, in Zig (oven-sh/bun#26772) and in C++ (oven-sh/bun#26773), and
closed both four months later with no review, when the tree moved to Rust. The issue gave the
column names of SQL clients as its reason. `Bun.SQL` renames columns now, in JavaScript and with
the rules of postgres.js (oven-sh/bun#45304), so nothing native calls these functions. What is
left is the request for the names, and the package behind them has 45 million downloads a week.

```ts
import { camelCase, snakeCase } from "bun";

snakeCase("createdAt"); // "created_at"
camelCase("created_at"); // "createdAt"
Bun.pascalCase("user_profile"); // "UserProfile"
Bun.kebabCase("XMLHttpRequest"); // "xml-http-request"
Bun.constantCase("maxRetryCount"); // "MAX_RETRY_COUNT"
Bun.capitalCase("two words"); // "Two Words"
Bun.dotCase("two words"); // "two.words"
Bun.trainCase("contentType"); // "Content-Type"
```

The contract is one sentence: each function returns what the function of the same name in
change-case 5.4.4 returns with `{ locale: false }`, for every string. A program can change its
import from `"change-case"` to `"bun"` and get the same names. These are the rules of the
package, and so the rules here:

- A word is a run of letters (`\p{L}`) and ASCII digits. Every other character separates words
  and is not in the result.
- A word ends before an uppercase letter that follows a lowercase letter or a digit (`fooBar`,
  `v2Beta`), and before the last uppercase letter of a run when a lowercase letter follows it
  (`XMLHttp` is `XML` and `Http`).
- The case of a word is what `toLowerCase()` and `toUpperCase()` give, with the full mappings:
  the uppercase of `ß` is `SS`, and a sigma at the end of a word is lowered to `ς`. The rest of a
  capital word is lowercase, so `innerHTML` becomes `innerHtml`.
- `camelCase` and `pascalCase` put `_` before a word that starts with a digit and is not the
  first: `version 1.2.10` is `version_1_2_10`, not `version1210`.

Where Bun differs from the package:

- The locale is never read. With no `locale` option the package maps with `toLocaleLowerCase()`
  and `toLocaleUpperCase()`, which use the default locale of the runtime. In Bun on Linux that
  locale is `en-US` whatever `LANG` and `LC_ALL` say, so there the package gives the same result
  with and without the option, and only slower.
- There are no options: `delimiter`, `locale`, `split`, `prefixCharacters`, `suffixCharacters`,
  `mergeAmbiguousCharacters` and `separateNumbers` have no counterpart, and a second argument is
  ignored, as `Array.prototype.map` needs it to be. The four other functions of the package
  (`noCase`, `pathCase`, `sentenceCase`, `pascalSnakeCase`) and `split()` are not there. The
  issue lists eight names, and each further name is one row, one constant and one declaration
  when somebody asks.
- A value that is not a string is converted with `ToString`, as `Bun.stripANSI` and
  `Bun.escapeHTML` do it, so `Bun.snakeCase(12.5)` is `"12_5"` and a symbol throws. The package
  throws a `TypeError` for a number, because it calls `input.slice`.

Three rules of the package are kept because the contract is the package, and each one is a
decision to make before these names are in a release of bun. The docs and the declarations state
all three.

- The `_` before a digit. `Bun.camelCase("address_line_1")` is `"addressLine_1"`. lodash and
  `SQL.toCamel` of this tree give `"addressLine1"`. The rule has a use: `snakeCase` gives
  `address_line_1` back, where `SQL.fromCamel("addressLine1")` gives `address_line1`.
  `.replaceAll("_", "")` after `camelCase` gives the other form.
- A combining mark is not a letter, so it separates words and is not in the result. For
  decomposed text that loses the accents. For scripts that write vowels or points as marks it
  cuts every word apart: `Bun.snakeCase("हिन्दी")` is `"ह_न_द"`, and the same happens to Bengali,
  Tamil, Thai and pointed Arabic and Hebrew. lodash keeps the marks. The one mark that stays in a
  word is U+0345, which the `i` flag of the package's expression lets through. A rule that keeps
  a mark with the letter before it would be a difference from the package for every string with
  a mark, and no other.
- The first letter of a capital word is one UTF-16 unit, so a first letter outside of the Basic
  Multilingual Plane (Adlam, Deseret, Osage and six more scripts) keeps its case. The package
  has an open pull request that reads a whole code point there (blakeembrey/change-case#373).

The shape came out of a design review before any code. It compared six ways to do this, from the
package's own regular expressions as a JavaScript builtin to a port of the Zig pull request, and
picked one C++ file next to `stripANSI.cpp`, where the five other string functions of the `Bun`
object are. `src/jsc/bindings/caseChange.cpp` reads the Latin-1 or UTF-16 units of the string in
place:

- An 8-bit string is read twice, through 256-entry tables, and ICU is not called. The first pass
  gives the length of the result and tells whether the result is the input. If it is, the input
  is returned and no string is made. If not, the second pass fills one string of exactly that
  length, 8-bit unless the uppercase of `µ` or `ÿ` takes it out of Latin-1.
- A 16-bit string is read once, into a buffer that is on the stack up to 256 units. A word with
  a unit above U+00FF goes to `u_strToLower` and `u_strToUpper` with the root locale, which are
  the two functions behind `toLowerCase()` and `toUpperCase()`, on exactly the units that the
  package passes to those methods. The result is 8-bit when every unit fits.

The review also found what would have been a bug in the first draft. The draft took the class of
a character (letter, uppercase, lowercase) from ICU's `u_charType`. Upstream main links ICU 79.1,
which has Unicode 18, since oven-sh/bun#47281, and the `\p{L}` of JavaScriptCore's regular
expressions is still Unicode 17. In one binary the two disagree on 12,500 code points (158,172
letters against 145,672), U+A7DD among them, and on macOS the ICU is the one of the system. So
the classes are a generated table of 8,041 bytes, `caseChangeTables.h`, that
`scripts/generate-casechange-tables.mjs` takes from the regular expression engine itself: the
engine is what the package reads, on every platform. The script gives the same bytes on the debug
build of this tree, on bun 1.4.3 and on Node.js 26.3. When a WebKit upgrade changes the engine's
tables, the test "every code point" fails and says to run the script again. The case of a letter
still comes from ICU, as it does for the package, so on an older macOS a letter that a recent
Unicode added can keep its case.

The two old C++ and Zig versions are the base of the design, and the commit credits their
author: the layer, one template over the two encodings, the word iterator and the style of a
function as data are from oven-sh/bun#26773. Their kernel is not: it took the class of a
character from two binary properties of ICU and mapped one code point at a time, so a CJK
character before an uppercase letter split a word, a combining mark stayed in one, and `ß` had no
`SS`. Their tests imported `change-case` without pinning it. This patch pins 5.4.4 in
`test/package.json` and `bench/package.json`, as `strip-ansi` is pinned there.

What the native code buys is the time of a call, and nothing else. The same eight functions are
five statements of JavaScript with the regular expressions of the package
(`bench/snippets/change-case.mjs` has them as a baseline), and as a builtin behind the same eight
rows they would give the same results with no table and no generator. That is the fallback if the
kernel is not wanted.

For programs that do not call the functions the commit adds data: eight rows in the table of the
`Bun` object. The eight names are also in the list of the ahead-of-time compiler
(`textTransformation`, the signature of `Bun.escapeHTML`) and are one feature, `CaseChange`, for
`--trim`, with a program in `test/bundler/trim-by-use`. An executable that names one of them
keeps the code and prints what plain Bun prints. An executable that names none has the code
removed, and a call through a computed name throws the error of a removed feature.

The commit was built and tested alone on oven-sh/bun 3bf1a06469, and every number below is from
trimmable release builds of that commit without and with this one, on x64 Linux (AMD EPYC). On
upstream it picks with one conflict, `SOUP.md`, which upstream does not have.

| Input of `bench/snippets/change-case.mjs` | `Bun`   | change-case on the same bun | plain JavaScript | change-case on Node.js 26.3 |
| ----------------------------------------- | ------- | --------------------------- | ---------------- | --------------------------- |
| `camelCase`, 9 characters                 | 37 ns   | 665 ns                      | 260 ns           | 657 ns                      |
| 10 characters, result is the input        | 15 ns   | 554 ns                      | 150 ns           | 623 ns                      |
| the same as a 16-bit string               | 28 ns   | 582 ns                      | 344 ns           | 616 ns                      |
| 19 characters                             | 59 ns   | 1,340 ns                    | 885 ns           | 1,130 ns                    |
| 14 characters of Latin-1 with `ß`         | 59 ns   | 974 ns                      | 678 ns           | 1,020 ns                    |
| 21 characters of Greek                    | 156 ns  | 1,470 ns                    | 952 ns           | 1,690 ns                    |
| 1 KB                                      | 1.88 µs | 40.6 µs                     | 33.8 µs          | 18.9 µs                     |
| 1 KB, result is the input                 | 0.97 µs | 22.4 µs                     | 20.9 µs          | 14.5 µs                     |
| 1 KB of Greek                             | 6.84 µs | 53.7 µs                     | 49.5 µs          | 41.2 µs                     |
| 16 KB                                     | 34.7 µs | 427 µs                      | 414 µs           | 384 µs                      |

- The package runs with `{ locale: false }`. That is 8 to 38 times the time of the function, and
  plain JavaScript is 6 to 21 times. With no options the package is slower on Bun than on
  Node.js, 1,070 ns for the first row, because a call of `toLocaleLowerCase()` with no argument
  is slow in JavaScriptCore.
- Five interleaved rounds of `camelCase("two words")` in a loop: 33 ns, against 506 ns for the
  package on the same binary and 575 ns on Node.js. Two runs of the same function differ by 3
  percent or less in a round, and by 10 percent over the rounds.
- Instructions on the main thread for one call, less the empty loop: 800 against 7,158 for two
  words, 429 against 6,249 when the result is the input, 3,895 against 17,359 for the Greek, and
  58,107 against 460,458 for 1 KB. `perf` is not in this container, so a 60-line program around
  `perf_event_open` counted them.
- Allocations, counted with breakpoints over 10,000 calls: 1 for a result that is new and 0 for
  one that is the input, in both encodings. ICU: 0 calls for an 8-bit string and for a 16-bit
  string of Latin-1 text, 1 call for a Greek word in `snakeCase` and 2 in `capitalCase`.
  `u_charType`: 0.
- 10,000 inputs that are already in the convention add 1 live string to the heap. With the
  package they add 27,017.
- The binary grows by 16,384 bytes: 10,240 of code and 9,536 of read-only data, of which the
  class table is 8,041, the Latin-1 tables are 768 and the table of the `Bun` object is 328 (117
  to 125 rows, index 280 to 282 entries). There is no new static initializer. In this fork the
  table of the `Bun` object costs 980 bytes more, because 131 rows are over the 128 where its
  index doubles. Starting `bun file.js` takes 4,254,261 and 4,259,439 instructions, a difference
  of 5,178 that is smaller than the 17,545 between two runs of one binary.

Tests: 166 in `caseChange.test.ts`. 138 are known answers, each through the 8-bit and the 16-bit
path: the words, the digits, Latin-1, Greek, Cyrillic, Turkish, the ligatures, CJK, Devanagari,
Thai, pointed Arabic, decomposed text, characters outside of the Basic Multilingual Plane and
surrogates alone. The rest compare with the package (a fixed set of 4,000 random strings, inputs
longer than the buffer on the stack, and every one of the 1,114,112 code points in three places
of a word, as one call for 4,096 code points, in 1.0 s on a release build) and pin the arguments,
the width of the result, a child process for each of four locales, the longest result in each
encoding to the character, and, in a process of its own, that 10,000 results that are their
inputs add no string cell. A debug build runs the package a hundred times slower, so there the
random strings are 300 and the code points are 5,888 from thirteen ranges. On the release build
of bun 1.4.3, 163 of the 166 fail, and the 3 that pass do not call the functions. Outside of the
tree the same comparison ran on a release build for every code point in six places of a word
with two separators, and for 6.4 million calls on 400,000 random strings in both encodings, with
no difference. The 62 results that the docs and the declarations show were run.

On upstream with this commit alone, on the release build: `caseChange.test.ts` (166), the
classification of the properties of `Bun`, `BunObject.test.ts` (5), `test/internal/trim` (1,026),
`test/internal/builtins-table` (133), the source lints (196), `stripANSI.test.ts` and
`escapeHTML.test.js` (308), and the `case-change` program of `test/bundler/trim-by-use`.
`bun-types.test.ts` passes (30). On the debug build of the stack the file passes with
`BUN_JSC_validateExceptionChecks=1`.

A review of the diff before the commit found no wrong result: its own runs were every code
point in 19 places of a word, 17.6 million random calls and the sanitizer. It found these, and
each is fixed:

- The commit did not pick onto upstream. Five insertions sat next to lines of the patch for
  `Bun.unescapeHTML`: a row of the table of the `Bun` object, the list of the classification
  test, a row and a section of the docs, and the end of a types fixture. They are on upstream
  lines now, and the fixture is a file of its own.
- Nothing had been built on upstream alone, and the size of the table was the size in this fork.
- No program of `test/bundler/trim-by-use` called the new feature.
- The benchmark ran the package with no options, which is its slow path on JavaScriptCore, and
  the first version of this entry said 11 to 50 times. Its row "1 KB same" was not the same
  string: 1,026 characters in and 1,025 out.
- No test could fail if the locale were read. With `nullptr` for the locale of the ICU call,
  the four new tests fail (`tıtle`, `ΑΛΦΑ`), and the 157 tests of the first version passed.
- The test of the limit had one size. The longest result is now pinned to the character: the
  limit of a string for an 8-bit input, and half of it for a 16-bit input, whose result goes
  through a `Vector`. The buffer grew by half at a time, as a `Vector` does, and such a step
  fails when it passes the limit of a `Vector`, which is well before the result does. It now
  grows to the exact size at that point.
- The docs said "the same on every machine", "letters of every script count" and "a string that
  is already in the convention is returned as it is". The first is not so on macOS, the second
  hid the rule for marks, and the third is not what `innerHTML` and `a_b_c` get.
- One test of this file passed on a bun without the functions: eight `undefined` imports are
  equal to eight `undefined` properties.

What is not done, and what was not run:

- macOS and Windows were not built. The two ICU functions are declared by hand where the SDK has
  no `<unicode/ustring.h>`, the way `bun_icu_normalize.cpp` does it for another header.
- A 16-bit string whose result is longer than 1,073,741,823 units is refused with an out of
  memory error, because its result goes through a `Vector`. The limit of a string is twice that.
- The words of a long string are found at about 1 ns for a character and a pass. No SIMD.
- A call of `toLocaleLowerCase()` with no argument derives the locale again every time in
  JavaScriptCore. That is why the package is slower on Bun than on Node.js with no options. It
  is not part of this patch.

Rebase notes. 64 patches onto oven-sh/bun 3bf1a06469, which is 10 commits after the base of
2026-11-02. One patch stopped the rebase: `legalComments`, in
`generateCompileResultForCssChunk.rs` and `css/printer.rs`, where upstream's CSS layer fixes
(oven-sh/bun#47797, oven-sh/bun#47810) added an `indent` to the printer options next to the
`license_comments` of the patch. Both stay. `bundler_comments.test.ts` (76), upstream's
`esbuild/css.test.ts` (104) and `password.test.ts` (102, next to upstream's new checks of the
arguments of `hash()` and `verify()`) pass on the debug build.

Two more things showed on the way, in older patches.

- `BunObject.test.ts` has a test of oven-sh/bun#46021 that copies every property of `Bun` under
  exception check validation, and it failed on the debug build: the builders of `Bun.JWT` and
  `Bun.Queue` returned with a throw scope that nobody checked. Upstream's builders for `$` and
  `Bun.sql` go through `checkedBunObjectValue` since that pull request, and now these two do.
  The fix is in the commits of the two patches. `jwt.test.ts` (87) and `queue.test.ts` (50) pass.
- A release build of the whole stack with `--trimmable=true` does not link: the trim link stops
  at `GuardWithoutReference` for `exec_fuzzilli` in `bun_runtime::cli::command::start`. Upstream
  links, and upstream with this commit links, so one of the patches that add a command is the
  cause. It is not found yet. `bun build --compile --trim` needs such a build, and the plain
  release build of the stack is not affected.

Files: `src/jsc/bindings/caseChange.cpp` (new), `src/jsc/bindings/caseChange.h` (new),
`src/jsc/bindings/caseChangeTables.h` (new, generated), `scripts/generate-casechange-tables.mjs`
(new), `src/jsc/bindings/BunObject.cpp`, `src/codegen/builtins/host/globals.builtins.ts`,
`src/codegen/builtins/host/features-bun.builtins.ts`, `src/trim/features/bun.def`,
`packages/bun-types/bun.d.ts`, `docs/runtime/utils.mdx`, `docs/runtime/bun-apis.mdx`,
`bench/snippets/change-case.mjs` (new), `bench/package.json`, `bench/bun.lock`,
`test/js/bun/util/caseChange.test.ts` (new), `test/bundler/trim-by-use/programs/case-change.ts`
(new), `test/integration/bun-types/fixture/case-change.ts` (new), `test/package.json`,
`test/bun.lock`, `test/js/bun/module-graph/module-graph-isolation.test.ts`,
`test/internal/trim/features.test.ts`.

### 2026-11-05: `import.meta.hot` in `bun --hot`

`bun --hot` evaluates every file again in the process that is running. So what a module started at
its top level is still there after a save: the interval, the listener, the child process, the file
watcher. The first example in the docs of `--hot` is a `setInterval` that every reload leaves
behind. The same page says that "Support for Vite's `import.meta.hot` is planned, to enable better
lifecycle management for hot reloading". oven-sh/bun#7337 (2023, 28 thumbs up) asks for a way to
run code before a reload, for `--watch` and for `--hot`. The `--watch` half has an answer since
oven-sh/bun#34660: the handlers of the kill signal run before the restart. The `--hot` half has
none, and oven-sh/bun#8963 ("Timers are not canceled after `--hot` reload") is the same request
from the other side. Under `--hot` the expression was `undefined`, because the transpiler folds it
away everywhere but in the dev server.

The feature is not new as a pull request. oven-sh/bun#32856 has been open upstream since June with
this contract. Its review in August ended with "The shape holds up [...] It should land, after the
items below", the items were answered the same day, and a project outside of Bun wrote that its
dev reload runs on the contract. Then main moved. The pull request conflicts since 2026-09-08, and
of its 70 hunks 25 no longer apply as they are written. This patch is that contract on today's
main, with its 13 tests, built another way.

```ts
// bun --hot server.ts
import { watch } from "node:fs";

// `data` is one object per module, and it outlives every reload.
const state = (import.meta.hot.data.state ??= { reloads: 0 });
console.log(`reloaded ${state.reloads++} times`);

// What this copy of the module starts is still running when the next copy starts its own.
const watcher = watch("./uploads", (event, file) => console.log(event, file));
const child = Bun.spawn(["bun", "worker.ts"], { stdout: "inherit" });

// Runs on a save, before any module is evaluated again. The reload waits for the promise.
import.meta.hot.dispose(async () => {
  watcher.close();
  child.kill();
  await child.exited;
});
```

What the object has, under `bun --hot`:

- `data`, an object that is kept for the module (by its URL, so a `?query` has its own) for the life
  of the process. A change to it and an assignment to it are both kept.
- `dispose(callback)`. Every callback registered since the last reload runs at the next one, in
  the order of the calls, so a module's run before those of the modules that import it. Each gets
  the `data` that its module has at that time. They all run before any module is evaluated again,
  also the ones of a module that the new code no longer imports. When callbacks return promises,
  the reload waits until all of them have settled. What is saved during that wait is part of the
  reload that waits: there is one reload, of the files as they are when the wait is over. During
  the wait the event loop runs as usual, also after an uncaught error.
- `accept()`, `decline()`, `on()`, `off()`, `prune()`, `invalidate()` and `send()`, which do
  nothing. They decide which modules an update replaces, tell of an update, or talk to a dev
  server. Here every module is replaced and there is no server, so code that was written for Vite
  or for Bun's dev server loads.
- An error that a dispose callback throws, and the reason of a promise that it returned and that
  rejects, are printed the way an error in a module is printed. The callbacks after it still run
  and the reload happens. The error is not an uncaught exception of the program:
  `process.on("uncaughtException")` does not see it, and the timers of the next run go on.
- The methods check `this` (`ERR_INVALID_THIS`), and `dispose` checks its argument
  (`ERR_INVALID_ARG_TYPE`).

Where it is: in your modules that a reload of `bun --hot <entry>` evaluates again, ES modules and
CommonJS files. Where it is not, and stays `undefined` with the calls removed by the transpiler,
as before:

- Without `--hot`, under `--watch`, in `bun test` (also `bun test --hot`), in `bun build` and
  `Bun.Transpiler`, in a compiled executable, in a `Worker`, and in a macro.
- In a package in `node_modules`. A published package uses `if (import.meta.hot)` to ask whether
  a dev server drives it: `spiceflow` and `vike-server` take another path when it is true. A
  package that is linked, or a workspace package, resolves to a path outside of `node_modules`
  and is one of your modules.
- In the entry point of `bun --hot -e` and of a script from standard input, which has no module
  wrapper that could hold an `import.meta`.

Three things follow from "every file is evaluated again" and are in the docs:

- A `--preload` script is evaluated once, so its dispose callback runs at the first reload and
  never again, unless the entry point imports the script too.
- `Bun.serve()`, `Bun.SQL` and `Bun.cron` already carry their state across a reload, and need no
  callback. A program that wants a new server for each reload stops the old one in `dispose()`,
  which frees the port at once.
- There is no timeout. A promise that never settles holds up the reload for as long as something
  else keeps the event loop alive. When nothing is left that could settle it, the reload goes on.

How it is built. A design review before the code compared six shapes, among them the pull request
as it is, a new node in the parser, and a Rust class with a phase machine in `reload()`. It picked
the smallest one. A review of the first version of this commit then changed how the reload waits
(below).

- The parser. `fold.rs` turns `import.meta.hot` into a constant in one arm. That arm now returns
  nothing when `Features::runtime_hot` is set, so the expression stays a property access. No
  other line of the parser changes, and there is no new node.
- One predicate. `BundleOptions::has_import_meta_hot(path, is_eval_entry_point)` says whether a
  module has the object. The transpiler asks it before a parse, and the property asks it before
  it answers, so the two cannot disagree about a module. It is false unless `runtime_hot` is set.
  `Run::start` sets that on the transpiler of the VM that `--hot` reloads, when there is an entry
  point and the program is not a compiled executable. A worker, `bun test --hot`, `bun bake` and
  the bundler have transpilers of their own and never see it.
- The object. The `ImportMeta` prototype of the main global of that VM gets one accessor, `hot`.
  It asks `src/js/internal/hot.ts` for the context of the module's URL. All state is in that
  module: a `Map` from URL to context, and the list of dispose callbacks. The pull request kept
  the state in C++: a lazy property on every `import.meta` cell, which on today's main takes the
  cell from 80 to 96 bytes for every module of every program, and three members on every global
  object. Here a program that does not read the property allocates nothing.
- The reload. `VirtualMachine::reload()` calls the dispose callbacks where it is, in the task that
  the file watcher posts, after it has cleared the terminal and before it lets go of the modules.
  When no callback returned a promise that is pending, the reload goes on in the same call, as it
  always did. Otherwise it returns, and the event loop runs as on any other turn. A reaction on
  the promise posts a task that does the second half of the reload. The run loop calls the same
  second half when the event loop has nothing left to wait for. The task carries the number of
  its reload, because a promise that the run loop went on without can settle later, while the
  next reload waits for its own. A save during the wait is dropped, because the second half
  reads every file again. The pull request parked the promise behind the
  `hot_reload_deferred` flag of the run loop instead. The design review found two faults in that
  on today's main: the loop that looks at the flag would spin, and after a run that threw, a
  dispose callback that waits for a timer would wait forever, because an uncaught error stops the
  timers of a `--hot` run until the next reload. Here the reload takes the failure off the VM
  before it calls the callbacks, so the timers run again while it waits, and its second half
  cancels what is left of the timers of the failed run, as it always did. A timer that a
  callback started and did not wait for is one of those. An uncaught error during the wait does
  not stop the event loop either: the callbacks are ending that run.
- The transpiler cache. A file with the expression has two outputs now. Both kinds of parse have
  the same features hash on purpose, so a file without the expression keeps one entry for both.
  What the parse did with the expression (absent, folded, kept) is in two spare bits of the byte
  that holds the module type, and an entry of the other kind is a miss that is written again. The
  version of the cache goes from 51 to 52, as `REVIEW.md` asks of every change to what an entry
  holds. The layout of an entry is the same, so no test that patches bytes at fixed offsets moves.

What a program pays that does not use it. All numbers are from release builds of oven-sh/bun
b1007f1177 without and with this commit alone, on x64 Linux.

- Without `--hot`, a parse tests one `bool` more and stores one byte for the cache, and the
  prototype of `import.meta` asks once whether its VM is the one that `--hot` reloads. 48 files
  with the expression in 16 forms, as ES modules, TypeScript and CommonJS, give the same bytes on
  both builds: the output of `bun build --no-bundle`, the output of `Bun.Transpiler`, and what
  the program prints (144 outputs). Loading 2,000 modules with the cache off takes 320.14 and
  320.25 million instructions, the smallest of five runs each: 57 more for a module, of about
  160,000. Five runs of one binary differ by 120 and more for a module, so this is below the
  noise.
- The number of `ImportMeta` cells after 2,000 imports is 2 and 2 without `--hot`, also when every
  module calls `import.meta.hot.dispose()`, and 2 and 2 under `--hot` for modules without the
  expression. A module that reads the property under `--hot` has its cell and one context.
- Under `--hot`, a reload of a program that never reads the property tests one `bool` more. A
  reload of a one-file program takes 1.27 to 1.35 million instructions without the commit and
  1.28 to 1.31 with it (three rounds of 1,000 reloads each, all threads). With one dispose
  callback it takes 1.43 to 1.47. The time from a save to the first line of the new run has a
  median of 1.3 to 2.2 ms without the commit, 1.6 to 2.0 ms with it, and 1.5 to 1.8 ms with a
  dispose callback (three interleaved rounds of 201 reloads). Rounds of one build differ by up
  to 0.8 ms.
- A wait of two seconds for a dispose callback takes 1 to 2 of 200 clock ticks of processor time,
  also after a run that threw.
- The executable grows by 4,096 bytes (140,478,752 to 140,482,848): 4,608 of code and 2,437 for
  the text of the internal module. One host function, one native closure, one getter, two C++
  exports and three Rust exports. `VirtualMachine` has two more bytes, `BundleOptions`, the
  parser and its features have one more `bool` each, and the record of a parse for the cache has
  one more byte.

Tests. 26 in a block of `test/cli/hot/hot.test.ts`. 13 are the tests of the pull request as they
are. 13 are new:

- CommonJS, a pair of `?query` URLs, and the property read through an alias, a destructuring, a
  computed name, `in` and an optional chain.
- After a run that threw, a dispose callback that waits for a loop of that run, which a timer
  wakes.
- An uncaught error during the wait, which does not end it.
- A callback that drains the microtasks, as `server.stop(true)` does, after one that returned a
  promise.
- A save during the wait.
- A promise that nothing is left to settle, and a `beforeExit` listener that keeps the event loop
  alive. In both, the reloads go on.
- A promise that settles only after its reload went on without it, while the next reload waits
  for a promise of its own.
- A package in `node_modules`.
- Every place where the property is `undefined`, each read in five ways and called once without
  a guard: without `--hot`, `--watch`, `--hot -e`, standard input, `bun test --hot`, a `Worker`,
  a macro, a `ShadowRealm` and an entry point in `node_modules`. The module that used the macro
  and the realm still has its object.
- A compiled executable that runs with `--hot` in `BUN_OPTIONS` (release builds only).
- The terminal is cleared before the callbacks run, so what they print stays on the screen.

One more in `test/cli/run/transpiler-cache.test.ts` follows the change time and the bytes of the
entries of three files through plain and `--hot` runs. On the release build of upstream without
the commit, 22 of the 26 and the cache test fail. Of the 4 that pass, two say what does not
change, and two say that a reload still happens where a wait could stop it.

On upstream with this commit alone, on the release build: `hot.test.ts` (51 pass, with the 26),
the three watch files (21), `transpiler-cache.test.ts` (35), the source lints (194),
`test/internal/builtins-table` (133), `test/internal/trim` (1,026) and `bun-types.test.ts` (30).
A release build with `--trimmable=true`, which is what CI builds, links. With it,
`bun build --compile --trim` gives an executable that prints what plain Bun prints and that
refuses `--hot`, as before, and the 26 tests pass.

On the debug build of the stack, which has the sanitizer: `hot.test.ts` (52), the four watch
files (35), `transpiler-cache.test.ts` (35), the hot reloading tests of the dev server and the two
`import.meta` files beside them (19), `minify/ImportMetaHotTreeShaking`, `import-meta.test.js`
(34), the source lints (198) and `test/internal/trim` (1,026). One test of the last, a graph of
200,000 nodes, needs more than the 5 seconds that a test has on this build when the machine is
busy. A program with every member, a CommonJS dependency, callbacks that throw and promises that
reject runs three reloads under `BUN_JSC_validateExceptionChecks=1`. The code blocks that the
docs gained were run, and so was each row of the table that says where the object exists.

The first version of this commit was a different patch. It had `bun:beforeUpdate` and
`bun:afterUpdate` events, it gave the object to packages too, and it waited for the promises in
place, from the run loop, with the loop that `bun test` uses to wait for a promise. A review of
that diff found these, and each is changed:

- With a `beforeExit` listener that keeps the event loop alive, the reloads stopped for good after
  the first one. The review wrote the continuation above as a prototype, and this commit has it.
  A reload is not handed to the run loop any more, and nothing waits in place.
- Two published packages change what they do when `import.meta.hot` is true, so packages keep the
  fold.
- The property and the parse disagreed in four places: the entry point of `--hot -e` had the
  property where the parse had folded the expression, a `ShadowRealm` and a macro got an object
  that no reload would ever call, and a compiled executable that ran with `--hot` crashed on the
  first read. The one predicate and the test of every place are the answer.
- An exception from the call of the callbacks was not taken before the next call into the engine.
- The events were a contract that nobody had asked for and that the review of the pull request
  had not seen. `on()` and `off()` do nothing again, as in the pull request.
- The first version kept the version of the cache, with a fourth state of the two bits for
  entries of older builds. `REVIEW.md` says that a change to what an entry holds changes the
  version. It is 52 now and the fourth state is gone.
- The example in the docs closed a `Bun.SQL` pool in `dispose()`. Bun carries the pool over a
  reload, so that example made every reload connect again. The docs now say what Bun carries.
- The builtin called `Map.prototype.get` and `Array.prototype.push`, which a program can replace.

One more fault showed after that review, in the continuation itself. The run loop goes on without
a promise that nothing is left to settle. When a later generation settled such a promise, its
task ended the wait of the reload that was waiting at that time, and the next modules ran while
the callbacks of that reload were still at work. The task now carries the number of its reload,
and a test holds it: on the build before the change the test fails.

A second review, of the rework, ran probes against the built binaries in six areas: the wait, the
engine, the agreement of the parse and the property, the cache, the tests and the docs. It found
three faults in the wait, and each is fixed with a test:

- A dispose callback can drain the microtasks: `server.stop(true)` does it when it closes a
  connection. The promise of an earlier callback then settled inside the call, before the builtin
  had made the promise that it counts the others with. The builtin threw a `TypeError` of its
  own, which counted as an uncaught error of the run and stopped the timers of the next one.
- After a run that threw, a callback that waited for a loop of that run never ended when the loop
  was parked on a timer, because the reload cancelled the timers of the failed run before it
  called the callbacks. With a server that kept the event loop alive, no later save was loaded.
  The timers now run again during the wait, and the second half cancels what is left of them.
- An uncaught error during the wait ended the wait and cancelled the timers that the callbacks
  waited for.

The same review found that the cache test could not fail. An entry that does not fit is deleted
and written again, and the file system gives the new file the inode of the old one. The test
compares the change time now. Three sentences of the docs were not the whole truth and are
corrected: the order of the callbacks holds for static imports, the types do not declare three
of the methods, and `--preserve-symlinks` makes a linked package a package. The test of the
places without the object could not tell a folded expression from one that is kept and reads
`undefined`. It calls `dispose()` without a guard now, and says that a `ShadowRealm` keeps the
call.

What is not done, and what was not run:

- There are no events. Vite emits `vite:beforeFullReload` before a reload of the page, which is
  what a reload of `--hot` is nearest to. A listener for it is never called here.
- Nothing is printed while a reload waits. A promise that never settles in a program that keeps
  its event loop alive looks like a reload that did not happen.
- During the wait the old modules still run, and what they import in that time is evaluated
  before the reload, not by it.
- `"hot" in import.meta` is true in every module of the program under `--hot`, also where the
  value is `undefined`, because the accessor is on the prototype that the modules share.
- In a `ShadowRealm` under `--hot` the value is `undefined` and the call is not removed, so a
  module that calls `import.meta.hot.dispose()` without a guard throws there. The two places that
  start a parse know the global that asked, so the fold is possible. It needs one more field in
  `ParseOptions`, which every place that fills the struct has to name, and one of those is a file
  of an older patch of this stack.
- A CommonJS file that goes through a `module._compile` hook (what `pirates` installs for
  `@babel/register`) or a custom `Module.wrapper` has no `import.meta` in Bun: `import.meta.path`
  throws a `ReferenceError` there on upstream too. `import.meta.hot` was the exception, because
  the transpiler removed it. Under `--hot` it now throws like the rest, also behind
  `if (import.meta.hot)`.
- A package that auto-install loads from the install cache, in a program with no `node_modules`
  directory, counts as one of the program's modules. The predicate knows a package by
  `node_modules` in its path.
- A module that a macro of the entry point loads first is parsed for the macro, so its
  `dispose()` calls are removed in that generation. A function that is called as a macro after
  its module was loaded for the program reads `undefined`, and a call without a guard throws.
- The parse asks the predicate with the path of the source, and the property asks with
  `import.meta.path`. The two strings differ for a plugin module with a relative key, for an id
  with a query and for a `blob:` URL of a file, and when only one of them names `node_modules`
  the parse and the property disagree. A bit that travels from the parse to the module's
  `import.meta` would end this and the two cases of macros.
- On Windows the tests save a file in place, as the tests of the pull request did, because a
  rename there has a moment without the file. A save in place can give two events, and so two
  reloads. With that branch forced on Linux, one test (the server that `dispose()` stops) failed
  4 times in 600 runs.
- The restart that this stack does under `--hot` when a loaded `.env` file changes (the patch of
  2026-08-23) replaces the process and calls no dispose callback.
- A context is never removed. A program that imports an unbounded number of URLs, such as a new
  `?query` for each request, and reads the property in each of them keeps one small object for
  each. Without the property such a program keeps its modules in the registry until the next
  reload, and no longer.
- macOS and Windows were not built. The Rust of the first version was type-checked for all
  twelve targets, and the rework has no line that depends on the platform.
- Without `--hot`, naming a method without calling it (`register(import.meta.hot.dispose)`) makes
  the transpiler remove the next call in the file. That is upstream's, and oven-sh/bun#36875 is
  open for it. Two more open pull requests are near: oven-sh/bun#30912 rewrites the note in the
  docs that this commit replaces, and oven-sh/bun#47525 changes what the loop of `--hot` and
  `--watch` does before it sleeps.

Whether this should go to oven-sh/bun#32856 as its next revision is upstream's call. The review
of the first version said that it should. soup does not push to oven-sh/bun.

Rebase notes. 65 patches onto oven-sh/bun b1007f1177, which is 9 commits after the base of
2026-11-03. One patch stopped the rebase: `redis.multi()`, in `js_valkey.rs`, where
oven-sh/bun#47944 replaced the `BackRef` that its scope guards held with `self`. The two guards of
the patch do the same now. `connection-failures.test.ts` (79) and the transaction tests of
`valkey.test.ts` (19) pass on the debug build. Nothing was dropped.

The release build of the whole stack with `--trimmable=true` still does not link, and more of
the cause is known. `exec_fuzzilli` returns a constant in a build without fuzzilli. In the build
of the stack the compiler removes the call of it, which the trim link looks for, and the link
stops at `GuardWithoutReference`. With the value behind `core::hint::black_box` that stop is gone,
and two more show: `FeatureBelowMinimum` for `Repl` (0.06 of the 0.08 MB that a feature has to
remove) and for `RuntimeTranspiler` (0.53 of 0.70 MB), whose entry point the linker has folded
with other code. None of the three is fixed. Upstream with this commit alone links.

Files: `src/js/internal/hot.ts` (new), `src/jsc/bindings/ImportMetaObject.cpp`,
`src/jsc/VirtualMachine.rs`, `src/jsc/virtual_machine_exports.rs`,
`src/jsc/RuntimeTranspilerCache.rs`, `src/jsc/error.rs`, `src/bundler/options.rs`,
`src/bundler/aot/options.rs`, `src/bundler/transpiler.rs`, `src/js_parser/lib.rs`,
`src/js_parser/fold.rs`, `src/js_parser/p.rs`, `src/js_parser/parser.rs`,
`src/js_parser/parse/parse_entry.rs`, `src/runtime/cli/run_command.rs`,
`packages/bun-types/devserver.d.ts`, `docs/runtime/watch-mode.mdx`,
`docs/bundler/hot-reloading.mdx`, `test/cli/hot/hot.test.ts`,
`test/cli/run/transpiler-cache.test.ts`, `test/integration/bun-types/fixture/index.ts`.

### 2026-11-07: `onResolve` is told the `kind` of a CSS `url()`, a `composes` and a conditional `@import`

A fix, not a feature. It is a commit of its own in front of `build.resolve()` of the same day
(dropped on 2026-11-16), which passes the `kind` of an import on and so needs it to be right.

A `Bun.build` plugin reads `args.kind` from a table of names that is indexed by the discriminant
of `ImportKind` (`enums.ImportKind` in `src/codegen/replacements.ts`). The table had 9 names for
12 kinds. It was right when it was written and was not updated when the enum grew, twice.

| import                                         | `args.kind` on bun 1.4.3 | now             |
| ---------------------------------------------- | ------------------------ | --------------- |
| `background: url(./pixel.png)`                 | `"internal"`             | `"url-token"`   |
| `composes: base from "./b"`                    | `undefined`              | `"composes"`    |
| `@import "./grid.css" supports(display: grid)` | `"url-token"`            | `"import-rule"` |

```ts
build.onResolve({ filter: /\.png$/ }, args => {
  // On bun 1.4.3 `args.kind` is "internal" for a `url()`, and this never runs.
  if (args.kind === "url-token") return { path: args.path, external: true };
});
```

What the commit does:

- The table has one name for each kind, in the order of the enum, with the variant beside it.
- `ImportKind::AtConditional`, the kind of an `@import` with a `supports()` condition, has the
  label of an `@import`, `import-rule`, and the error label `@import`. Both were empty strings:
  `ResolveMessage.importKind` was `""` for such an import that did not resolve.
- `src/jsc/ResolveMessage.rs` had a copy of the label table. It reads `ImportKind::label()` now.
- `Bun.ImportKind` has `"composes"`.

oven-sh/bun#38549 ("label conditional CSS @import records as import-rule") is open upstream and
changes the same lines of `src/ast/lib.rs`, `src/codegen/replacements.ts` and
`src/jsc/ResolveMessage.rs` in the same way. This commit follows it, so that the rebase can drop
this commit when that one lands. Its test for `importKind` is here under the same name.
oven-sh/bun#38542 is open for the `importKind` types. `"html_manifest"` is a kind that a callback
can be told too, and it is not in the type: oven-sh/bun#38621, also open, changes what that kind
is, and the type can follow it.

Tests: `test/bundler/bundler_plugin.test.ts` builds an entry with every kind of import that a
source file can have and compares what a catch-all `onResolve` is told: 12 imports, 8 names.
`test/bundler/bun-build-api.test.ts` reads `importKind` of the error for an `@import` that does
not resolve, with and without a `supports()` condition. Both fail on bun 1.4.3.

What it costs: nothing at run time. The table is 3 strings longer, and `ResolveMessage.rs` lost
a function.

Files: `src/ast/lib.rs`, `src/codegen/replacements.ts`, `src/jsc/ResolveMessage.rs`,
`packages/bun-types/bun.d.ts`, `test/bundler/bundler_plugin.test.ts`,
`test/bundler/bun-build-api.test.ts`.

### 2026-11-09: in-source tests for `bun test`, `import.meta.vitest` and `includeSource`

A module can keep its tests next to the code they test, the way Rust does with `#[cfg(test)]` and
Vitest with `if (import.meta.vitest)`. oven-sh/bun#3560 has asked for it since July 2023 and has
47 thumbs-up and no pull request. Since oven-sh/bun#44833 (2026-10-31) `"vitest"` is a module
that `bun test` has built in, so a project that comes from Vitest keeps its test files as they
are. Its in-source tests were the part that did not come along: `import.meta.vitest` was
`undefined` everywhere, so the blocks never ran, and nothing found the files. Now:

```ts
// src/math.ts
export function add(...numbers: number[]) {
  return numbers.reduce((a, b) => a + b, 0);
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test("add", () => {
    expect(add()).toBe(0);
    expect(add(1, 2, 3)).toBe(6);
  });
}
```

```toml
# bunfig.toml
[test]
includeSource = ["src/**/*.ts"]
```

```sh
bun test                 # the test files, and src/math.ts
bun test ./src/math.ts   # one file, with or without includeSource
bun build ./src/index.ts --outdir dist --define import.meta.vitest=undefined   # no tests in the bundle
```

The rules of `import.meta.vitest`:

- It is the `"vitest"` module of `bun test` in the module that runs as the test file. That is
  Vitest's rule: its `moduleEvaluator.ts` defines the property on the `import.meta` of the module
  whose file is the current test file. `test`, `expect`, `vi` and the rest are what
  `import { test, expect, vi } from "vitest"` gives, so a test gets the test context as its
  argument and not a `done` callback.
- The answer is one `bool` of the module's `import.meta`, set when that object is made: an ES
  module gets it when it is linked and a CommonJS module when it starts, both in
  `ImportMetaObject::create`. It is set for the module under the path of the test file, made
  after the preloads of the file and before the end of its turn. So it is `undefined` in a
  module that the test file imports, in a preload, also one that imports the test file, in a
  `Worker`, and in a second copy of the test file that `import("./math.ts?copy")` or a
  `Bun.ModuleGraph` loads.
- A module keeps its answer. The copy of `src/math.ts` that a test file imported reads
  `undefined` also while `src/math.ts` has its turn.
- Outside of `bun test` the property does not exist: `"vitest" in import.meta` is `false`, and
  the `import.meta` of `bun run` is what it was. Under `bun test` the accessor is on the
  prototype, so `"vitest" in import.meta` is `true` in every module, where Vitest has an own
  accessor on the `import.meta` of the test file. `Object.keys(import.meta)` is unchanged.
- The globals of the file come from `"bun:test"` unless `globals = "vitest"` is set, as in any
  file that does not import from `"vitest"`. A Vitest project that writes a bare `test()` in
  such a block has `globals: true`, and `globals = "vitest"` is what that becomes in bunfig.toml.
- `bun test` drops a `define` of `import.meta.vitest`, as Vitest does. A project sets it to
  `undefined` for its bundles, and `[define]` of bunfig.toml is for every command.

The rules of `includeSource`:

- A string or an array of strings in `[test]` of bunfig.toml. The patterns are read as those of
  `testMatch` are: matched against the path of a file relative to the project root, a `./` at
  the start is dropped, and a pattern that starts with `!` takes files away. A list of only
  negated patterns names no file.
- A file that a pattern matches is a test file if its text contains `import.meta.vitest`. That
  is Vitest's test too (`isInSourceTestCode`). The scan reads the file to find out and loads
  nothing, so a source file without tests does not run because a pattern names it. It reads
  regular files only, in pieces of 64 KiB up to the first that has the text.
- The rest of discovery is as it was: the extension needs a loader for code, `node_modules` and
  hidden directories are not scanned, `root`, `pathIgnorePatterns` and the filters on the command
  line apply, and a file with a test name is a test file whatever the patterns say. `testMatch`
  takes no source file away. A path on the command line runs without a pattern, as it did.

The turn of such a file. Without `--isolate` or `--parallel`, all test files share one module
registry. By the time it is the turn of `src/math.ts`, `math.test.ts` has usually loaded it,
with `import.meta.vitest` undefined, and loading it once more would do nothing. So the tests run
in a copy of the file that is of the turn alone:

- The text decides, and no name does. `Environment::of_file` reads each test file for the
  `@vitest-environment` comment, and looks for `import.meta.vitest` in the same bytes. A
  `*.test.ts` that has the text is handled as a source file is, and a file without it loads as
  test files always did.
- Before the load, and after the preloads, `JSMock__putTestFileAside` puts aside what an earlier
  load left of the file: the ES module, the CommonJS module of `require.cache`, and every module
  that imports it. That is the routine that module mocks use to take a module out
  (`evictModulesAndTheirImporters`), with a flag that keeps what goes, as it has always kept
  the modules of a preload.
- The load then evaluates the file as the test file. What it imports is what the other test
  files have, except a module that imports the file back: that one was put aside, and is
  evaluated for the turn as well.
- When the file is done, the copy of the turn goes, with what imported it meanwhile, and what
  was put aside comes back (`giveBackPreloadModules`). Other test files have the copies that
  they had: an `instanceof` over two of them holds, a later `mock.module()` of the file reaches
  every importer, and a test file that imported the file is not evaluated a second time.
- A later import of a file that nothing had loaded evaluates it as an import. So the top-level
  code of a file runs once for its tests and once more if something imports it, in every order
  of the files.
- A test file that mocks modules is replaced by a copy of its exports when it ends, so that a
  later import does not run it again. A source file is not: later test files import it as the
  module that it is.
- A file that is named twice on the command line has had its turn the second time, and that
  load is an import.
- A preload that mocks the file with `mock.module()` fails the file with a message. The load
  would get the mock, and no test.
- `--rerun-each` does this on each run, for a CommonJS file too. A test file without the text
  keeps what `--rerun-each` did: its ES module leaves the registry and nothing else.

The maintainer's answer on the issue, in 2023: "the hard part is it forces the test runner to
load every single file in the repository searching for tests to run". This loads none of them. A
project names the directories that have such files, the scan reads what the patterns match and
looks for one string in the bytes, and a run without `includeSource` reads nothing.

This is the third version. The first answered at the time of the read, with `import.meta.main`,
and took the file alone out of the registry before the preloads. Six reviews found that a preload
that imports the file called `test()` in a preload, that a later test file could hold two copies
of a class, and that a CommonJS file was never evaluated again. The design review that followed
moved the answer to the making of `import.meta`, which has held since, and had the loader take out
the importers of the file as well, for good. The second version built that, and five more reviews
found seven bugs in it: a `mock.module()` in an in-source test left later files a frozen copy of
the exports, a test file that had imported the file ran again for whoever imported it next, a
module that a preload hook had loaded kept the copy that was gone, and each turn had the importers
evaluated again (1,210 evaluations in a fixture where this version has 210). Two plans of the
design review did not hold either. It had `--rerun-each` share the eviction, and upstream pins the
opposite in `test/aot/rerun-import-back.test.ts`. And it let a name decide that a file is never
evaluated again, which silently left out the tests of a `*.test.ts` with the guard, and of a
source file that `testMatch` names. Three of the reviewers named the same way out, which is this
one: a copy for the turn, and the earlier ones back. This version ran against 32 reproducers
of the second round, which it passes but for the limits below. It was not reviewed again.

Tests, in `test/cli/test/bun-test.test.ts` (`in-source tests`, 32 tests). All pass on the
debug build and all fail on bun 1.4.3:

- the module in the test file, with the test context, and `undefined` in an import, a preload, a
  `Worker` and under `bun run`;
- `includeSource` as a string and as a list, next to `testMatch`, with `./` and `!`, under
  filters, `pathIgnorePatterns`, `node_modules`, hidden directories and a file that is not code,
  and a file whose text lies across the first 64 KiB that the scan reads;
- a source file that a test file imported runs its tests in its own copy, and the test files
  after it load nothing again;
- the text decides: a `*.test.ts` with the guard that another test file imported runs its
  tests, a test file without the text is not evaluated for its turn, and a file that is named
  twice runs its tests once;
- after the turn, an `instanceof` holds over the test files before and after it, for a module
  that imports the file, for one that loads it with `import()`, and a test file that imported
  the file is not evaluated for the file that imports it later;
- a module that imports the file back is evaluated with it for the turn;
- a block that throws fails its own file only, in both orders;
- `mock.module()` of the file in a test file before its turn and in one after;
- `vi.doMock()` in the tests of the file, a later reader of a live binding, and `--rerun-each`;
- a preload that mocks the file fails the file;
- a lazy read in the first copy, a `?query` copy and a `Bun.ModuleGraph` copy read `undefined`,
  and a later test file has the first copy;
- a preload that imports the file, in one process and with `--isolate`, `--isolate=modules` and
  `--parallel`;
- a CommonJS file that a test file required, also with `--rerun-each`;
- a path that is not ASCII;
- `--isolate`, `--isolate=modules`, `--parallel`, `--parallel --no-isolate`, `--rerun-each`;
- `coverageSkipTestFiles` keeps the file in the report;
- the three errors of the bunfig.toml key, and the note of a run that finds no test;
- `[define]` of bunfig.toml on `bun build` and on `bun test`, and `--define` on `bun test`.

`test/cli/test/test-aot.test.ts` has two for `--aot`: an ES module with in-source tests that a
test file imported gives the same output with and without `--aot`, and a CommonJS file that a
test file required gives the message. Both pass on the debug build.
`test/integration/bun-types/fixture/vitest/patterns.ts` and `globals.ts` have the type, one for
each of the two entries that declare `"vitest"`.

Other suites on the debug build of this commit:

- With a longer timeout, all pass: `test/js/bun/test/mock/mock-module.test.ts` (307),
  `test/cli/test/global-setup.test.ts` (95), `test/cli/test/test-environment.test.ts` (113) and
  `test/internal/source-lints/` (199).
- With the 5 seconds of the default: `test/cli/test/bun-test.test.ts` 305 pass and 2 fail,
  `test/cli/test/isolation.test.ts` 151 and 1, `test/cli/test/parallel.test.ts` 57 and 1.
  `test/cli/test/rerun-each.test.ts` (7), `test/aot/rerun-import-back.test.ts` (2),
  `test/aot/fixed-runs-rerun.test.ts` (5) and the two `--rerun-each` tests of `test-aot.test.ts`
  pass.
- The two of `bun-test.test.ts` are "instances of a class nested too deeply to print are a
  RangeError" and "the data of events nested too deeply to print are a RangeError". They take
  6.5 and 5.6 seconds on a debug build, and pass with a longer timeout.
- The one of `isolation.test.ts`, "no other builtin module patches a global class when it
  loads", starts a `bun test` whose one test loads every builtin module. That took 12 seconds
  in the run of the whole file and 5.9 alone, against the 5 of the inner run.
- The one of `parallel.test.ts`, "each worker has a unique JEST_WORKER_ID", gives each of three
  files 200 ms, and a worker of a debug build starts slower than that. With 3 seconds the three
  workers each take a file.
- With the default timeout, `mock-module.test.ts` and `global-setup.test.ts` lose between 1 and
  17 tests to it from run to run on this machine, which took between 51 and 114 seconds for
  the second of the two. Those are the tests with `--isolate=modules` and the ones that start
  three processes.
- "once per run with --aot" of `global-setup.test.ts` crashed in two runs of the whole file on
  the builds of this day, and passed in every run alone. The crash is in the compiler of
  oven-sh/bun#47942, on a compile thread: `WTF::removeIterator` (`HashTable.h:1638`) under
  `JSC::AOT::Typed::LinkFlow::findWhatSomeLaneWasGiven`, which `tellOnLanes` runs on several
  threads. That reads like two lanes at one hash table under the iterator check of a debug
  build. A reviewer saw it in two of three `--aot` runs of a fixture of its own. It was not
  looked into further, nothing of this stack is on that path, and it is not fixed here.

What a run that has no such file pays:

- Outside of `bun test`: `ImportMetaObject::create` reads `isBunTest` and takes no branch, once
  per `import.meta` that is made. The prototype has no new property.
- Under `bun test`: one `CustomGetterSetter` for each global that builds the prototype of
  `import.meta`. For each `import.meta` that is made, one call that reads a `bool` of the VM and,
  while a test file has its turn, compares the key of the module with the path of the test
  file. The new `bool` is at offset 0x49 of the cell, in the padding behind
  `isOfCompiledModule`, so `sizeof(ImportMetaObject)` is 88 bytes as before (read from the DWARF
  of the debug object file).
- For each test file: one search for the text in the bytes of the file, each time that
  `Environment::of_file` has read it. At the start of its turn two fields are reset, and at the
  end one `bool` is tested.
- For each directory entry without a test name, the scanner asks whether `includeSource` is
  set. No file is opened for it when it is not.
- The plugin state of a global has three more fields: a map, a string and a `bool`.
- `bun test --aot` reads each test file once more before it compiles, to look for the text: the
  compile has to know that an entry point runs again.

None of this is measured. The design review asked for seven measurements on release builds of
this commit and the one before it: syscalls with the feature unused, cells per global,
instructions per `import.meta`, work per test file, syscalls of the scan, binary size, and the
cost of a file that is evaluated again. There is no release build of the fork in the container,
and `strace`, `perf`, `valgrind` and `bloaty` are not installed. The list above is read from the
code. One count was taken, on the debug build, for a run that has such files: a chain of 200
modules over 5 files with in-source tests, and 6 test files that import the chain, with the
turns of the two kinds in alternation. It evaluates 210 modules, 205 for the test files and one
more for each of the 5 turns. The second version evaluated 1,210.

What is not done, and what was not run:

- The tests run in a second copy of the file when something has loaded it, so the top-level
  code of the file runs twice in one process. A file that registers itself under a fixed name in
  a module that stays fails in its turn (`"plugin" is already registered`), and needs
  `--isolate`. Vitest with `isolate: false` evaluates such a file twice as well.
- A preload that imports the file keeps its copy for the turn of the file, and so does a module
  that loaded the file with `import()`, which no import statement ties to it. A `beforeEach` of
  the preload that resets the state of the file resets that copy, and the tests inside the file
  do not see it. Vitest 5.1.0 has two copies there as well, and runs the tests of the file in
  both: of four runs of two tests, the one that needs the reset in the second copy fails. Here
  the two tests run once, and that one fails the same way.
- A test file whose text has `import.meta.vitest` and whose tests are outside of the block:
  a test file that imports it runs those tests, as it always did, and the turn of the file now
  runs them too. The docs say to keep the tests in the block.
- `import.meta.main` is `true` in the file while it runs as the test file, as in any test file,
  and in the copy that a preload imports. The docs give the guard
  `import.meta.main && !("vitest" in import.meta)`. In Vitest 5.1.0 `import.meta.main` is
  `false` there.
- `reactCompiler` leaves a test entry point alone, so the copy that runs the tests is not
  compiled. The other test files import a compiled copy.
- `--aot`: a compiled file has one copy, so the turn of an ES module with in-source tests runs
  the file again in place, as `--rerun-each` does, and what imported it reads the new exports.
  A compiled CommonJS file runs once in a realm, so one that has run before its turn fails with
  a message that says so, where it would have had no tests. The message also comes for the
  second run of such a file under `--rerun-each`.
- The text has to be `import.meta.vitest`. A file that writes `import.meta?.vitest` or reads
  the property through a variable is not found by `includeSource`, and gets no copy of its own
  when something has loaded it. Vitest has the same test for the first of the two. A file in
  UTF-16 is not found either.
- A `vi.mock()` inside the block is not moved above the imports of the file. Vitest hoists it.
- `assert` and `should` are not on the object, as they are not on `import * as vitest`.
- A copy of the file that its own tests load under the same path, with `vi.resetModules()` or
  after `delete require.cache[...]`, is the test file again and calls `test()` inside a test.
  A `vm.SourceTextModule` that is given the path of the test file as its identifier reads the
  module too. A plugin that resolves the test file into a namespace leaves it without tests,
  because the key of the module is no longer the path.
- There is no flag for `includeSource` on the command line. Vitest has none.
- A `--rerun-each` of a CommonJS test file without the text still evaluates it once, as
  upstream pins it.
- `--watch` ran its first pass by hand, and no pass after a change. macOS and Windows were not
  built or run.
- `test/integration/bun-types/bun-types.test.ts`: 29 pass and 1 fails, "promises nothing that a
  schema of the bindgen breaks", which runs `src/codegen/bindgen.ts` and stops at a directory of
  the WebKit sources that this container does not have.

To pick this commit onto upstream, these places need a hand, because it sits on other patches
of this stack:

- `src/runtime/cli/test/Scanner.rs` reads the patterns of `includeSource` with `TestMatch` of
  the `testMatch` patch (2026-10-13), and the scan asks it beside `test_match`. Without that
  patch, `includeSource` needs its own list of `bun_glob` patterns.
- `src/bunfig/bunfig.rs` calls `module_paths()` of the `globalSetup` patch (2026-10-31).
- `src/jsc/bindings/ImportMetaObject.cpp`: the accessor goes into
  `ImportMetaObjectPrototype::finishCreation` next to `hot` of the `import.meta.hot` patch
  (2026-11-05). Without that patch the function has no such block yet.
- The docs sections refer to `testMatch`, and two tests use it.

Rebase notes: 70 patches onto oven-sh/bun 2596ac5d39, one commit after the base of 2026-11-07.
That commit is oven-sh/bun#47942, the rewritten ahead-of-time compiler, with 35,875 files.
Eleven patches had text conflicts, all solved by hand: `--dry-run`, `lines()`,
`--reporter=json`, `--last-failed`, the `bytes` loader, `kill`/`signal`/`timeout` of the shell,
`globalName`, `collectCoverageFrom`, `alias`, `globalSetup` and `build.resolve()`. Four needed
more than the text:

- Web Storage: upstream now fails the build for a table of host functions that nothing reads,
  so `JSStoragePrototypeTableValues` is in its list of known ones
  (`src/codegen/builtins/collect-webcore-tables.ts`).
- The `bytes` loader: `src/aot/load/loaders.rs` has a new error type and a match over every
  loader.
- SQL cursors: `PostgresSQLQuery::queue` lost the two lines of a field that upstream removed.
- `globalSetup`: the `--aot` test compiles for most of a minute on a debug build, so it has a
  timeout of three minutes.

Nothing dropped. The fork's `bun-types`, `source-lints` and `Packages CI` runs for the push of
2026-11-08 were green. The work took until the night after, about 02:30 UTC on 2026-11-10, most
of it for the two rounds of review, the design review and the two rewrites.

Files: `src/jsc/bindings/ImportMetaObject.cpp`, `src/jsc/bindings/ImportMetaObject.h`,
`src/jsc/bindings/BunPlugin.cpp`, `src/jsc/bindings/BunPlugin.h`,
`src/jsc/bindings/BunCompiledModules.cpp`, `src/jsc/bindings/headers-handwritten.h`,
`src/jsc/VirtualMachine.rs`, `src/jsc/compiled_program.rs`, `src/runtime/cli/test_command.rs`,
`src/runtime/cli/test/Scanner.rs`, `src/runtime/test_runner/environment.rs`,
`src/runtime/test_runner/jest.rs`, `src/bunfig/bunfig.rs`, `src/options_types/context.rs`,
`src/aot/load/runtime_types.rs`, `packages/bun-types/vitest.d.ts`,
`docs/test/writing-tests.mdx`, `docs/test/configuration.mdx`, `docs/test/discovery.mdx`,
`docs/runtime/bunfig.mdx`, `docs/compiler/debugging.mdx`, `test/cli/test/bun-test.test.ts`,
`test/cli/test/test-aot.test.ts`, `test/integration/bun-types/fixture/vitest/patterns.ts`,
`test/integration/bun-types/fixture/vitest/globals.ts`.

### 2026-11-10: `Bun.SMTPClient`, email over SMTP

Bun has a client for Postgres, MySQL, Redis and S3, and none for the oldest of the protocols a
server speaks: it cannot send an email without a package. oven-sh/bun#1652 has asked for one
since December 2022 and has 31 thumbs-up. oven-sh/bun#27327 (February 2026) is `Bun.SMTPClient`
in Zig: 11,599 lines in 28 files, with DKIM and a table of well-known services, without types and
without docs. It has had conflicts since the move to Rust. This patch takes the name of its
class, the names of its methods and its result, and is a smaller thing underneath: one TypeScript
builtin over the sockets of `Bun.connect`, with the types and a docs page.

```ts
const smtp = new Bun.SMTPClient(
  "smtp://ada%40example.com:app-password@smtp.example.com:587",
);

const { messageId, accepted, rejected } = await smtp.send({
  from: "Ada Lovelace <ada@example.com>",
  to: ["grace@example.org", "Charles Babbage <charles@example.org>"],
  subject: "Grüße 👋",
  text: "It computed the Bernoulli numbers.",
  html: '<p>It computed the <b>Bernoulli numbers</b>. <img src="cid:plot@example.com"></p>',
  attachments: [
    { filename: "notes.pdf", content: Bun.file("./notes.pdf") },
    {
      filename: "plot.png",
      content: Bun.file("./plot.png"),
      cid: "plot@example.com",
    },
  ],
});

await smtp.verify(); // connect and log in, to find a wrong password at startup
await smtp.close(); // QUIT. Optional: an idle connection does not keep the process alive
```

The names of the options and of the message fields are Nodemailer's (`host`, `port`, `secure`,
`requireTLS`, `ignoreTLS`, `auth: { user, pass }`, `tls`, `from`, `to`, `cc`, `bcc`, `replyTo`,
`subject`, `text`, `html`, `attachments`, `headers`, `envelope`, `raw`), and the result is its
`{ messageId, accepted, rejected, envelope, response }`, as in oven-sh/bun#27327. A URL is Bun's
own addition, as `Bun.SQL` and `Bun.RedisClient` take one: `smtp://` for a port with STARTTLS,
`smtps://` for a port that starts with TLS.

The connection:

- The client connects when the first message is sent, keeps the connection, and sends one message
  at a time in the order of the `send()` calls. Before it uses a connection a second time it sends
  `RSET`, because only a command finds out that the server closed an idle connection, and gives
  the answer five seconds. Without one the client connects again. Nothing is sent twice: the
  check comes before `MAIL FROM`.
- An idle connection does not keep the process alive (the socket is unreferenced between
  messages), so a script that sends a message exits. After `idleTimeout` (30 s, or `0` for never)
  the client says `QUIT`. A connection carries 100 messages, and then the client opens a new one.
  `close()` says `QUIT` after the messages that wait, and `await using` calls it. A closed client
  connects again when it is used.
- Port 465 and `smtps://` start with TLS. Every other port starts in clear text, and the client
  sends `STARTTLS` when the server offers it and asks for the extensions again after the
  handshake. The certificate and its name are checked, as for `fetch()`. The name is the host that
  the program asked for unless `tls.serverName` (or `servername`) says otherwise.
  `rejectUnauthorized: false` takes any certificate. `requireTLS` fails without `STARTTLS`, and
  `ignoreTLS` never uses it.
- `auth: { user, pass }` logs in with `AUTH PLAIN`, or with `AUTH LOGIN` where the server has only
  that, and `auth: { user, accessToken }` with `AUTH XOAUTH2`. A response that does not fit on a
  command line of 512 octets, such as an access token of 2,000 characters, goes on a line of its
  own (RFC 4954). A server that offers no method for the credentials is an error. The message
  does not go out without the login that was asked for.
- `connectionTimeout` (30 s) covers everything up to a session that can take a message: the
  connection, TLS, the greeting, `EHLO`, `STARTTLS` and the login. A connection attempt that hangs
  is called off when the time is up, and the error says how far the attempt got. `socketTimeout`
  (5 min, the time RFC 5321 gives a server) is for one reply, at any time.
- The messages that wait while a connection attempt fails are rejected with its error, and are
  not read or encoded first. A server that cannot be reached costs one timeout and not one per
  message, and a wrong password costs one refused login.
- With the code 421 a server says that it is closing the connection. The client says `QUIT` and
  gives the session up. When the 421 answers `MAIL FROM`, `RCPT TO` or `DATA`, the server has
  nothing of the message. If the connection was open before the message, the message then goes
  over a new connection, once. In every other case `send()` rejects with the reply. A message
  that a server may have is never sent again.
- A `send()` that nothing waits for and that fails is an unhandled rejection, as it is for every
  other promise. The client's own bookkeeping is not on the promise that the caller gets.

Where it is stricter than Nodemailer, on purpose:

- **Credentials do not cross a network in clear text.** When the connection is not encrypted and
  the host is not `localhost`, `127.x.x.x` or `::1`, the client does not log in and `send()`
  rejects with `ERR_SMTP_TLS`. `net/smtp` of Go has the same rule. Whoever sits between the client
  and the server can take `STARTTLS` out of the reply to `EHLO`, and Nodemailer then sends the
  password as base64. `ignoreTLS: true` is how a program says that the server really has no TLS.
- **A line break in a field is an error.** A CR, an LF or a NUL in an address, a name, a subject,
  a header name or value, a file name, a content type, a content ID or a message ID is a
  `TypeError` before a connection is made. Nodemailer strips or folds them. A subject often comes
  from a form on a web page, and an email that is sent anyway hides the attempt. An ID also takes
  no other control character, and neither an ID nor the local part of an address may be what a
  mail program reads as an encoded word.
- **A name that is not known is an error.** An option, or a field of a message, of an attachment,
  of an address or of an envelope, that the client does not know is a `TypeError`. `requireTls`
  for `requireTLS` would be a check that is silently not made, and `priority` or
  `envelope.sender` a message that differs from what the program meant. The names in `tls` are
  checked too: `checkServerIdentity` is refused by name, because the socket would never call it.
- **Only a plain object is read.** Options and fields are the own properties of the object, each
  read once into an object without a prototype. What pollutes `Object.prototype`
  (`ignoreTLS = true`, a `bcc`) is not an option and not a recipient. An instance of a class, an
  object that inherits from another, or `headers: new Headers()` is a `TypeError`: what is on a
  prototype would be read as if it were not there. It is the rule that `Bun.JWT` of this stack
  has for a payload.
- **No method of an object of the caller is called for what goes on the wire.** A list of
  references is read by index, the time of a `Date` with the `getTime` of `Date.prototype`, and
  the bytes of a `Blob` with the `bytes` of `Blob.prototype`.
- **What the server says in clear text after its reply to `STARTTLS` is an error**, not the first
  reply of the encrypted session (the client side of CVE-2011-0411).
- **A raw message gets CRLF line ends.** A lone LF or CR becomes a CRLF before the dots are
  stuffed, so `"\n.\n"` in a raw message cannot end the data for a server that takes a lone LF for
  a line end (SMTP smuggling, CVE-2023-51764).
- No error message shows a password, a token or the URL that they were in. An error about the
  URL, the host or `auth` names the option and the type of the value, never the value, and
  `Bun.inspect()` of a client shows the host, the port and two booleans.

The message:

- Everything on the wire is ASCII with CRLF line ends. A line has at most 78 characters wherever
  there is a place to break it, and never more than 998. So a server needs no extension. Text that
  is not ASCII is an encoded word (RFC 2047, base64, whole characters per word) in a header, and
  quoted-printable in a body, where a soft line break never parts the bytes of one character and a
  space at the end of a line is written as `=20`. A body of short ASCII lines is sent as it is
  (`7bit`).
- A header that is ASCII is written as it is and folded in front of its own white space, so that
  unfolding gives it back to the last space, and a header that a program reads
  (`List-Unsubscribe`) has no encoded word in it. Text that has a whole encoded word is written
  as one, so that it arrives as it was written. A name with two spaces in a row is in quotes.
- The tree is the one that mail programs expect: `multipart/mixed` of the body and the
  attachments, the body a `multipart/alternative` of the text and the HTML, the HTML a
  `multipart/related` (with `type="text/html"`) with the attachments that have a `cid`. A level
  with one child is left out.
- An attachment is a string, bytes, or a `Blob` such as `Bun.file()`. Bytes are copied when
  `send()` is called, and a `Blob` is read when its message is about to be sent. The type comes
  from the `Blob` when that says something, and otherwise from the extension of the file name.
  A file name that is not ASCII, or that is longer than a line, is written twice, as mail
  programs read one form or the other: `name="=?UTF-8?B?...?="` and `filename*=utf-8''...`
  (RFC 2231, in numbered pieces of whole characters). An email is attached as `message/rfc822`
  only when `contentType` says so, and then in `7bit`, as RFC 2046 requires. A `.eml` file
  without the type is `application/octet-stream`.
- A domain that is not ASCII is sent in its ASCII form. A local part that is not ASCII is taken
  in the envelope only (`bcc`, `envelope`, the addresses of a raw message), and only by a server
  that offers `SMTPUTF8`. In a header it is an error.
- `bcc` is in the envelope and not in the headers. `envelope` (`from`, `to`, `cc`, `bcc`) sets the
  sender and the recipients for the server apart from the headers, with `from: ""` for the null
  sender. Its recipients take the place of those of the message. `raw` sends a message that is
  already written, with `BODY=8BITMIME` when it has bytes that are not ASCII and the server has
  the extension.
- The `Date` header is worked out from the time value with integer arithmetic, for the years 1900
  to 9999. No method of a `Date` is called, so a program that has put a mock in the place of
  `Date` sends mail with the time that its `Date.now()` gives. `Message-ID` is a new UUID at the
  domain of the sender. A boundary has 122 random bits and a counter.
- The data goes out in one piece. A message with lines that start with a dot is copied once,
  with the dots doubled, and not written line by line.

Errors have `name: "SMTPError"` and one of eleven codes, from `ERR_SMTP_AUTHENTICATION_FAILED` to
`ERR_SMTP_UNSUPPORTED`. When a reply of the server is the reason they carry `responseCode`,
`response` (the reply with its code) and `command` (without its arguments), and
`ERR_SMTP_RECIPIENTS_REJECTED` carries `rejected`. An error of the socket or of TLS
(`ECONNREFUSED`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `ERR_TLS_CERT_ALTNAME_INVALID`) is passed on as it
is. After a refusal of the sender, of every recipient or of the message, the connection takes the
next message. A refusal that comes with a hang-up is the error, and not the closed connection:
of the greeting, of `EHLO`, and of a message that is still going up, where the client waits for
the socket to report its end so that what the server said before is read first.

How it is built. `src/js/internal/smtp.ts` is loaded when `Bun.SMTPClient` is first read, like
`Bun.Queue` and `Bun.JWT` of this stack. It has two halves that do not know each other: the
message (addresses, headers, MIME) and the connection (one reply at a time, each read before the
next command). The native side is the property in `BunObject.cpp` and eleven codes in
`ErrorCode.ts`.

- The socket is made in two steps, with the `newDetachedSocket` and `doConnect` that `node:net`
  uses, so that a connection attempt can be called off. `Bun.connect()` gives the socket only
  when it is connected, and a connect that hangs kept the process for about two minutes after
  the timeout.
- The socket is always one for clear text. TLS is put on it with `socket.upgradeTLS()`, for port
  465 at once and for the others after `STARTTLS`. A detached socket that is made for TLS leaves
  the check of the certificate name to `node:tls`, and `upgradeTLS()` makes it. The handlers of
  the plain socket keep getting the encrypted bytes, and ignore them.
- A write that the socket takes only part of waits for `drain`.
- A session that the client gives up is ended with `unref()` and then `end()`, in that order: a
  socket that has been ended is not asked again whether it holds the process, and with TLS it
  waits up to ten seconds for a server that does not answer the close.
- A client belongs to the `Bun.ModuleGraph` whose code made it. It takes
  `AsyncContextFrame.currentGraphFrame()` when it is made and runs everything later in that
  frame, whoever calls. So a graph that is disposed takes the connections of its own clients
  along, as it takes every socket of `Bun.connect`, and leaves the connection of a host's client
  that it only used. A client of a disposed graph rejects with `ERR_SMTP_CONNECTION_CLOSED`, says
  `connected: false`, and its `close()` resolves.

What changes for a program that does not use it: `Bun` has one more property, which loads
nothing until it is read, `Object.keys(Bun)` has one more name, and the table of error codes has
eleven more entries. The module is 61,410 bytes of JavaScript in the debug build. The size in a
release build is not measured: the container has no release build of the fork.

This is the third version, after two reviews. Each review had seven parts (the protocol, security,
the message format, the life of a connection, the public surface, the rules for builtin modules,
the tests), and a second reader tried to refute every finding before it counted.

The first version was reviewed with 50 findings that held, two of them critical:

- Header injection from input that has no CR, LF or NUL. An address with a local part that is
  not ASCII was written into `From`, `To` or `Cc`, and the message was then turned into bytes one
  byte per character, so U+010D and U+010A became a real CRLF on the wire. Now such an address
  is refused in a header, and a message that is not ASCII after it was encoded is never sent.
- `contentType` of an attachment took a CR or an LF in front of a `;`, the `Date` header was
  written by the caller's own `toUTCString()`, and the constructor printed the password in some
  of its errors.
- A 421 was handled like any refusal. A connection attempt that hung stayed behind its timeout
  for two minutes. Every message in the queue waited its own timeout for a server that was down.
  A host's client that a `Bun.ModuleGraph` had used first hung for ever once that graph was
  disposed. `tls.rejectUnauthorized: false` did not take a certificate for another name, and
  `tls.servername` was overridden without a word.
- Options and fields were read through the prototype chain, and names that were not known were
  ignored, so `envelope.cc` of Nodemailer dropped its recipients silently.
- Ten tests had `EHLO [127.0.0.1]` in their expectations and failed on a machine with a full
  host name, and four assertions held with the behaviour they named taken out.

The module and its tests were written again, and reviewed again: 38 findings, none critical,
about 30 after the ones that more than one part found. The two injections stayed closed. What
the second review found:

- The door of the `Date` was open for one more object: a `references` array with a `join` or a
  `map` of its own wrote what it liked into the header, and a `Blob` with a `bytes()` of its own
  chose what was sent as `raw`.
- Reading only own properties had opened the opposite hole. An options object that is an
  instance of a class, or that inherits from its defaults, was read as empty: the client talked
  to `localhost:587` without `requireTLS` and without a login, and said nothing.
- A `send()` that nobody awaited failed without a trace, because the client had its own handler
  on the promise it returned.
- A body of lines that start with a dot cost two socket writes a line: 4 MB of them took 20 to
  35 seconds and 480 MB, and over TLS each write was a record of its own, 16 times the size of
  the message. Now 4 MB of such lines go out in 459 ms (release bun, the module as a file).
- The refusal that a server sends in the middle of an upload was lost again whenever the
  client's own write found the connection closed first. Its test sent a one-line message and
  never reached the code.
- After the client gave up a TLS session, the process stayed for 12 seconds when the server did
  not answer the close. `host: ""` next to a URL sent the credentials of the URL to this machine.
  The errors about `host` and `name` printed the value, which is a URL with a password when the
  value is wrong in the usual way. Unknown names in `tls` were dropped. An ID took an escape
  sequence. A header that a program reads was turned into encoded words for a `=?` in a URL. A
  long access token did not fit on the command line of `AUTH`. A `Blob` whose type was not a
  media type made `send()` fail for a field that nobody had set.
- Tests: nothing noticed a message that was sent twice, the rule about credentials had one host
  name and one kind of credential, and five fixes of the first round were not reached by the
  tests that came with them.

Every finding of both reviews is dealt with in this version. Most are fixed, each with a test.
A few are what the docs now say: the retry after 421 on a connection that only a `verify()` had
used, the white space at the ends of a header that mail programs drop, the list of differences
from Nodemailer, and where to read the `code` of a socket error in TypeScript. One fix has no
test: the five seconds that the check of a used connection may take, which a test would have to
wait for. To see that the tests hold, 36 of the checks were taken out one at a time in a copy of
the module, and each time at least one test failed. That ran on the released bun with the module
loaded as a file, where the 12 tests that start a process or need a `Bun.ModuleGraph` cannot
run. The version after the second round was not reviewed a third time.

Tests, in `test/js/bun/smtp/`: 96 tests in two files, and a scripted mail server
(`mail-server.ts`, over `node:net` and `node:tls`) that records the commands of each session. All
pass on the debug build, but for the first run after a link (see below), and all fail on bun
1.4.3.

- `smtp-message.test.ts` (26): the headers, the body and the result of a message; text and HTML as
  alternatives; quoted-printable; attachments from strings, bytes and `Bun.file()`, and the type
  that each gets; a long file name that is not ASCII; an inline image; boundaries where
  `crypto.randomUUID` is a mock; an attached email; encoded words and folding; headers that
  arrive as they were written, to the last space; lines of at most 78 characters; `bcc` and
  `envelope`; lines that start with a dot, and the number of writes that 20,000 of them cost; a
  lone CR; a raw message and `BODY=8BITMIME`; bytes that change after `send()`; a `Date` whose
  methods lie, an array and a `Blob` with methods of their own, and a program without the
  built-in `Date`; a table of 53 fields with a line break, a control character or an encoded
  word where none may be, none of which makes a connection; names that are not known; objects
  that are not plain; errors that do not repeat the message; fields that are read once, and a
  polluted `Object.prototype`.
- `smtp.test.ts` (70): the commands of a session and their order; `close()` with messages
  waiting; a connection that the server closed while it was idle, one that does not answer the
  check, and a reply that nothing asked for; replies of several lines and in pieces; the `HELO`
  fallback; `await using`; the process that exits with an idle connection (clear text, after
  `STARTTLS`, with TLS), after a connection attempt that hangs, and after a TLS session that the
  server leaves open; a `send()` that nobody awaits; `idleTimeout`; the `Bun.ModuleGraph` that
  owns what it made; 4 MB on the wire with and without TLS; 421 in every place, and a message
  that is not sent twice; the hundred messages of a connection; the shared error of a failed
  attempt; `PLAIN`, `LOGIN` and `XOAUTH2`, and a response that is too long for the command line;
  a refused login without the password in the error; certificates that are not trusted or are
  for another name; `requireTLS` and `ignoreTLS`; a refused `STARTTLS`; what the server offered
  before TLS; credentials that stay off a clear-text connection, for five names of this machine
  and both kinds of credential; clear text behind the reply to `STARTTLS`; a handshake that does
  not finish, under each of the two timeouts; refusals with and without a hang-up, also in the
  middle of 6 MB; `SMTPUTF8`; the forms of the constructor, the options it refuses, and what its
  errors do not show.

Other checks, on the debug build of this commit unless it says otherwise:

- Against a mail server that is not this patch's own: `smtp-server` 3.21.4 of Nodemailer, with
  `mailparser` 3.14.3 to read what arrived. `STARTTLS` with `AUTH PLAIN` and a message with names
  that are not ASCII, a domain that is not ASCII, four attachments and an inline image; TLS from
  the first byte with `AUTH LOGIN`; `XOAUTH2`; a wrong password and a wrong token; three messages
  over one connection; a raw message; the `SIZE` limit. Everything arrived as it was sent. The
  script is not in the repository: the tests do not install packages.
- 2,100 random messages (subjects and names with punctuation, control characters, emoji and
  right-to-left text, bodies with every kind of line end, dots, `From ` and `=`, attachments of 0
  to 5,000 bytes under odd names) through the client and `mailparser`: every field and every byte
  came back. 400 of them through the `email` parser of Python 3.13 with its strict policy: no
  line over 998, no byte that is not ASCII, and two kinds of defect, both expected. One is the
  encoded words in the quoted `name` parameter, which is the form that Nodemailer, Thunderbird and
  Gmail write. The other is the control characters that the input had in a display name. These
  runs used the released bun with the module loaded as a file, because a debug build is 10 to 50
  times slower.
- The date arithmetic against `Date.prototype.toUTCString()`: two million random times between
  the years 1900 and 9999, and every day from 1899 to 2101. No difference.
- A text body of 4 MB that is not ASCII goes out in 321 ms, quoted-printable and the socket
  included, on the released bun with the module as a file. The first version took about 10 s.
- `test/integration/bun-types/bun-types.test.ts`: 30 pass, with
  `test/integration/bun-types/fixture/smtp.ts`.
- `bun lint` has no finding in the new files, and `src/codegen/check-types-of-modules.ts` has
  none in `src/js/internal/smtp.ts`.
- `test/internal/source-lints/` (204) and the tables of builtin modules and of second texts in
  `test/internal/` (156 and one skipped), all with the released bun, because the debug build runs
  into the timeouts of these. In the last run of the source lints two ran into their timeouts on
  a busy machine, "no tracked file of the compiler or its tests is ignored" and "C++ sources
  compiled into Bun do not include <iostream>", and both pass alone. "Every property of Bun is
  classified" of `module-graph-isolation.test.ts` passes on the debug build.

What is not done, and what was not run:

- No message went to a mail service on the internet. Every server was on `127.0.0.1`: the
  scripted one and Nodemailer's. Gmail, Outlook, Amazon SES and Postfix were not tried, and
  `XOAUTH2` has only seen the implementation of `smtp-server`.
- macOS and Windows were not built or run. The test of a connection attempt that hangs is
  skipped on Windows and on musl, as the other users of its helper are.
- There is no pool of connections, no streaming of a message, no DKIM, no `CRAM-MD5` or
  `OAUTHBEARER`, no `DSN`, no `PIPELINING`, no group syntax in address lists, no `service` table
  and no `tls.checkServerIdentity`. oven-sh/bun#27327 has DKIM and the table.
- A local part that is not ASCII is refused in a header. Writing one needs the message itself to
  be `SMTPUTF8` (RFC 6532), which this client never writes.
- The names of `tls` are a list in the module, taken from `src/runtime/socket/SSLConfig.bind.ts`.
  A TLS option that upstream adds there is refused by this client until the list has it.
- A `Message-ID` of the client's own making is longer than 78 characters when the domain of the
  sender is longer than 38. There is no place to fold it.
- The tests of the rule about credentials need a name for this machine that is not a loopback
  name. Five are tried, and a name that does not reach the machine is a skipped test. All five
  connect in this container.
- In the first run after the debug binary was linked, one test ran into the 5 seconds of the
  default, twice out of the last three links and a different test each time: "an address that
  needs SMTPUTF8 is only sent to a server that has it", which loads `node:url` for a domain that
  is not ASCII, and "an idle connection does not keep the process alive in clear text", which
  starts a process. Such a run takes 60 to 90 seconds, and every later one 30 to 35, with 96
  passing in eight of them. That reads like a binary of 1.6 GB that is not in the page cache
  yet. It was not looked into further.
- Nothing is measured on a release build of the fork: the container has none.

One trap of the build is worth knowing for whoever writes a builtin module. The preprocessor that
turns `$ERR_...(` and the other `$` intrinsics into calls (`src/codegen/builtin-parser.ts`) reads
`\\]` in a regex literal as an escaped bracket. After `/["\\]/g` it skipped to the next `]` of the
file and left eleven `$ERR_INVALID_ARG_VALUE(` calls as they were: no build error, and a
`ReferenceError` when one of them ran. The class is written `[\\"]` here, every pattern of the
module is a constant at the top, and a comment there says why. Upstream has the same shape in
`src/js/internal/fs/glob.ts`, where no intrinsic comes after it. The fix is not in this patch,
because it is not part of the feature. It was handed off as a separate bug and the hand-off was
discarded, so this paragraph is the only place where it is written down.

Rebase notes: 71 patches onto oven-sh/bun 98cda0d8b12, four commits after the base of 2026-11-09.
One of the four is oven-sh/bun#48120, the compiler's new optimizations with a newer WebKit. Three
patches had text conflicts, all solved by hand: the `bytes` loader (`src/bundler/ParseTask.rs`),
the `kind` of a CSS import (both tests kept in `test/bundler/bun-build-api.test.ts`) and in-source
tests (`docs/compiler/debugging.mdx`, `BunPlugin.cpp`, `compiled_program.rs`). Two needed more
than the text:

- In-source tests: `JSC::AOT::isEvaluatedFile` is gone from WebKit. `Bun__AOT__hasRunCommonJSFile`
  asks `JSC::AOT::hasRequireCacheEntry` now.
- Web Locks: `test/internal/second-texts-of-modules.test.ts` failed for
  `node/worker_threads.ts`, whose first text has the `locks` getter of that patch. The second
  text in `src/js/ahead-of-time/` has it now, with the new SHA-256 of the first.

Nothing dropped. The fork's `bun-types`, `source-lints` and `Packages CI` runs for the push of
the rebased stack (6c2f0c17aae) were green. The work took from the morning of 2026-11-10 to about
00:30 UTC on 2026-11-11, most of it for the two reviews and the two rewrites. The second review
alone took 3.4 hours.

One more thing was found and fixed on the way. `bun src/codegen/check-types-of-modules.ts` is a
step of upstream's `lint.yml` that the fork's CI does not run. It reported 27 type errors of this
stack: 26 in `src/js/internal/sql/postgres.ts`, from the cursors patch of 2026-10-26 (two members
under symbols that TypeScript takes for one, and a `case` that falls through), and one in
`src/js/internal/static_server.ts`, from `bun serve` (the `Stats` of `node:fs` where the module
has one of its own). Both patches have the fix now: casts, a `@ts-expect-error falls through` as
`src/js/internal/readline/interface.ts` has one, and `$Node.Stats`. The JavaScript that the build
makes of the two modules is the same to the byte, with the same SHA-256 before and after, so no
test was run again for them. What the check still reports in this container is three errors
about `vendor/WebKit`, which the container does not have and the lint job downloads.

Files: `src/js/internal/smtp.ts`, `src/jsc/bindings/BunObject.cpp`,
`src/jsc/bindings/ErrorCode.ts`, `packages/bun-types/bun.d.ts`,
`docs/runtime/networking/smtp.mdx`, `docs/runtime/bun-apis.mdx`, `docs/docs.json`,
`test/js/bun/smtp/smtp.test.ts`, `test/js/bun/smtp/smtp-message.test.ts`,
`test/js/bun/smtp/mail-server.ts`, `test/js/bun/module-graph/module-graph-isolation.test.ts`,
`test/integration/bun-types/fixture/smtp.ts`.

### 2026-11-11: background commands in Bun Shell, `cmd &` and `wait`

`` $`server & client` `` threw `Background commands "&" are not supported yet.` before anything
ran, and so did `bun exec` and every `package.json` script with a `&` that `bun run` hands to Bun
Shell, which on Windows is all of them. The interpreter's half of the feature has been in the
tree since oven-sh/bun#9631 (merged in April 2024), which added an `Async` state and switched it
off in the parser before it landed. oven-sh/bun#22525 (September 2025) switched the parser back
on and changed nothing else, and the stale bot closed it. This patch finishes the feature and
adds the `wait` builtin that it needs.

```ts
import { $ } from "bun";

// Both run at the same time. The promise settles when both have exited.
await $`bun run api & bun run web`;

// Three at once, then the command that needs all three.
await $`
  curl -sO ${a} &
  curl -sO ${b} &
  curl -sO ${c} &
  wait
  cat a.json b.json c.json | wc -c
`;

// One job for each round of a loop. Each has its own copy of $f.
await $`for f in *.png; do bun run optimize.ts $f & done; wait; echo "all done"`;
```

What it does:

- `list &` starts the whole and-or list before it as a job, as in sh: `a && b &` runs `a` and
  then `b` in the background (the parser draft of #9631 took only `b`). A pipeline, a subshell,
  an `if`, a loop, a `[[ ]]` and an assignment can be jobs. `&` ends a command the way `;` does,
  so `a & b` is two commands, and `a &; b`, `a & && b` and `a & | b` are errors that name the
  operator.
- A job runs in a copy of the shell's state, taken when the `&` runs. Its `cd`, assignments and
  `export` stay inside it, and it keeps the directory and the variables it started with, which is
  what makes `for f in ...; do work $f & done` give each job its own `$f`. The status of `cmd &`
  is 0. The standard input of a job is empty unless it is redirected, as in a shell without job
  control.
- `wait` waits for the jobs that its own environment started and exits with 0. In a subshell, a
  pipeline member, a `$( )` or another job it waits for the jobs started there and for no others,
  so it cannot wait for itself. `wait <operand>` prints `not a child of this shell` and exits
  with 127, which is what sh answers for a pid that it did not start.

Where it is not sh, on purpose:

- **The script waits for its jobs.** `` await $`server &` `` settles when `server` has exited,
  and what it printed is in the output. `bun exec` does the same, and `bun run` where it uses Bun
  Shell. sh returns at once
  and leaves the job running. A job that outlives the script would need an owner for the output
  buffers, the parsed script and, on Windows, a process that is spawned detached, so that shape
  is not in this patch. It is also what #9631 built, and what `deno task` does.
- **The exit code is that of the last foreground command.** A job that fails does not change it
  and does not reject the promise (`deno task` fails fast instead).
- **`$( )` waits for every job started inside it**, also one that redirects its output. In sh a
  job holds the pipe open, which comes to the same thing unless it redirects, so
  `pid=$(server > log & echo $!)` returns at once there. That idiom needs `$!`, which is not in
  this patch, and the sh rule can come with it.
- **Jobs do not ignore Ctrl+C.** sh has them ignore it in a script. Here a Ctrl+C with nothing
  but jobs or a `wait` in the foreground ends `bun run`, and the terminal sends it to the jobs
  too.

What was wrong with the state that was switched off, and why the parser switch alone was not the
feature:

1. The job ran on the env of the statement that launched it, by pointer, and started three
   event-loop turns later. `cd /tmp &` moved the script, a loop's jobs all saw the last value of
   the variable, and `(cmd &)` and `$(cmd &)` left the job with an env that was freed.
2. The job reported itself done to its parent at once and kept the parent's node id, which was
   then reused by another node.
3. A job inside `$( )` wrote its output through a raw pointer into a buffer that the
   substitution freed when its own script ended.
4. `a && b &`, `(a; b) &`, `for ...; done &`, `while ...; done &` and `x=1 &` hit a `panic!`.
5. On the mini loop (`bun run`, `bun exec`) the exit code was preset to 1 and a job that ended
   before the script finished it with that.

How it is built now. A job is a root of the node tree that owns its env, made at the one place
that runs an `&` (`Interpreter::launch_job`, from `spawn_expr`) with `dupe_for_subshell`, the
copy that `( )`, `$( )` and pipeline members already use. It starts in the same trampoline run:
`Yield::Job` puts the launching statement on the stack that pipelines use to start their members,
runs the job until it waits for something, and then goes on with the statement. The old state
took four event-loop hops and a heap box per job. `Interpreter::job_done` is the one place a job
ends, and it continues at most one thing: the `wait` of the env that launched the job, the `$( )`
around it, or the end of the script. A `$( )` counts the jobs that write into its buffer
(`capture_holds`) and is not done before the last of them, also when the script is killed in
between.

A job is the first thing in the shell that runs beside the env it was copied from, and two
things that had been safe were not any more. Both were found by the review of the first version
of this commit, with a use-after-free under ASAN:

- `cd` stored `PWD` and `OLDPWD` as slices into the env's own path buffers, and a copy of the env
  shared those values. A job read the launcher's next `cd` as its `$PWD`, or freed memory once
  the launcher was gone. They are refcounted copies now, as `export` already made them.
- A loop asks for the event loop's turn every 128 rounds, and on the mini loop (`bun exec`,
  `bun run`) it polled for I/O in the middle of that request. With a second loop running
  beside it, the poll ran that loop inside the first one, and so on: an assertion in debug
  builds, a hang in one shape. The poll is at the top of the resumed task now, where nothing of
  the shell is on the stack. This is a fix to the loops of 2026-09-23 and 2026-10-16, and one of
  the new `bun exec` tests needs no `&` to show it.

A loop that starts jobs which loop themselves gives the thread up with the first job that asks
for it (`job_start_ends`): otherwise the jobs would reset the round count that the loop around
them shares, and that loop would start every job before the event loop got a turn.

As in bash, a job that is a simple command or a pipeline is still in the loops around it, so
`break &` says nothing, and a compound job starts outside of them like `( )`.

Removed on the way: the `ShellAsync` task tag with its three dispatch arms (89 tags, was 90),
`ShellAsyncTask`, the parent walk that every spawned process made to ask whether it was in the
background (a flag on the env now), the check for an `Async` child after every statement, and
the `panic!` table. A `$( )` inside a job does not read the script's stdin.

What a script without `&` runs that it did not run before: one more name in the builtin table,
three small fields in each env copy, a count that is read once when a `$( )` ends, one allocation
for each `cd` (the copies of `PWD` and `OLDPWD`), and on the mini loop the moved poll.

Not in this patch: `$!`, `wait <pid>`, `jobs`, a `kill` builtin, `$?`. The status of a job is
dropped until one of them can ask for it. Two limits of the shell that a job runs into and that
are upstream's, both in the docs now: a command takes one redirection, so a job that sends both
streams to a file is `cmd &> log &` and not `cmd > log 2>&1 &` (oven-sh/bun#9455), and a
redirection target is opened on the shell's own thread, so `producer > fifo & consumer < fifo`
stops at the first open and cannot be killed (`src/io/openForWriting.rs` says "this should be
concurrent").

The gate that this removes was a decision of the review of #9631 and not an oversight:
"It'd probably be reasonable to ship if else separately from &", "This seems very sketchy" on the
teardown of the old `Async` node, and `wait` was missing. This is `&` shipped on its own, with
`wait`, a job env of its own and an ordinary teardown.

It needs three patches of this stack under it: `.kill()` and `.timeout()` of 2026-09-15
(666582ff9a3), the only way to end a script from JavaScript whose job does not end, and the loops
of 2026-09-23 (e89e964cdd5) and 2026-10-16 (abf7bccf11a), for the round count above and for the
`until [[ -e go ]]` gate that most of the tests use. A cherry-pick onto upstream is the four
commits. Of the open pull requests of upstream, oven-sh/bun#46168 (stop builtins when a script is
stopped) is the one that meets this: when it lands, a parked `wait` needs an arm in its stop path.

Measured: `size_of` with a temporary assertion under `cargo check`, on the first version of the
commit. `Node` stays at 176 bytes, `ShellExecEnv` goes from 376 to 392, `Interpreter` from 600
to 640, and the job node is 120.
Not measured: instruction counts, syscall counts and the binary size from release builds of the
base and of this patch. The container had time for the debug build only, so none of those
numbers exist.

Tests: `background.test.ts` is new and is a table: ten ways to write a job, each also held back
behind a gate that only opens after the `&`, in nine places where a job can start, 189 rows
whose output follows from their parts. 27 of the rows run under `bun exec` as well, with four
scripts that cross the 128 rounds with several loops at once. `bunshell.test.ts` has a
"background commands" block (jobs that need each other's HTTP request to finish, so a script
that ran them one after the other would hang; the env copy with `$PWD`; stdin; `break`; `$( )`;
the syntax errors). `commands/wait.test.ts` is new. `kill.test.ts` kills a script with jobs, with
a parked `wait` and with a `$( )` that waits for a job, and `yield.test.ts` throws a JavaScript
error in each of those states. `exec.test.ts` has six cases for the mini loop, with the one of
point 5. `shell-worker-terminate-leak.test.ts` ends a worker with jobs in flight under
LeakSanitizer. `run_command.test.ts` sends a Ctrl+C to a script that waits for a job. No test
sleeps.

Files: `src/shell_parser/parse.rs`, `src/runtime/shell/states/Async.rs` (rewritten),
`src/runtime/shell/interpreter.rs` (`launch_job`, `capture_owner`, `job_done`, `park_wait`,
`job_start_ends`, the env fields, `PWD` in `change_cwd_impl`), `src/runtime/shell/Yield.rs`,
`src/runtime/shell/states/Stmt.rs`, `src/runtime/shell/states/Expansion.rs`,
`src/runtime/shell/builtin/wait.rs` (new), `src/runtime/shell/Builtin.rs`,
`src/runtime/shell/mod.rs`, `src/runtime/shell/subproc.rs`,
`src/runtime/shell/dispatch_tasks.rs` (the poll of the mini loop), `src/runtime/dispatch.rs`,
`src/event_loop/ConcurrentTask.rs`, `docs/runtime/shell.mdx`,
`test/js/bun/shell/background.test.ts` (new), `test/js/bun/shell/bunshell.test.ts`,
`test/js/bun/shell/commands/wait.test.ts` (new), `test/js/bun/shell/parse.test.ts`,
`test/js/bun/shell/lex.test.ts`, `test/js/bun/shell/kill.test.ts`,
`test/js/bun/shell/yield.test.ts`, `test/js/bun/shell/exec.test.ts`,
`test/js/bun/shell/shell-worker-terminate-leak.test.ts`, `test/cli/run/run_command.test.ts`.

The commit was written twice. A design pass came first and a review of the finished commit
after it, 8.4 hours each, which is why a feature of 2026-11-11 was pushed on the morning of
2026-11-12. The review found the two faults above, a debug assertion in `job_done` that was
false for `x=$(a & b & wait)`, a counter change of the first version that hung pipelines of
loops under `bun exec`, and a path for freeing a `$( )` env late that nothing could reach and
that is gone. Of its 17 findings one is not taken up: a separate env kind for jobs, which it
called optional.

The stack was rebased onto oven-sh/bun 447ff870b60 first: 72 patches, nothing dropped, five
conflicts of one line each (the "Not supported" table of `docs/compiler/compatibility.mdx`
twice, `docs/compiler/size.mdx`, `docs/compiler/debugging.mdx`, and the `Bun.JWT` line next to
the rewritten `Bun.sql` getters in `src/jsc/bindings/BunObject.cpp`).

### 2026-11-12: `blockExoticSubdeps`, no git or tarball URL dependency that the project did not ask for

A dependency does not have to come from the registry. `"left-pad": "github:someone/left-pad"`, a
git URL and a tarball URL are dependencies too, and pnpm calls such a source _exotic_. Nothing that
bun has for the supply chain reaches it: `minimumReleaseAge` reads a publish time that a git
repository does not have, and the registry cannot take down what it does not host. A package that
is taken over can add one line to its manifest, and every install of it then fetches code from a
server of the attacker's choice. pnpm added `blockExoticSubdeps` for this in 10.26.0, and its
current docs have it on by default. oven-sh/bun#30336 asks for it (15 upvotes). With the setting,
only the project itself can ask for a dependency from such a source:

```toml
[install]
blockExoticSubdeps = true
```

```
$ bun install
error: refusing to resolve "left-pad@github:someone/left-pad" declared by some-package@1.4.0: blockExoticSubdeps allows git and tarball URL dependencies only in this project's package.json files

note: add "left-pad": "github:someone/left-pad" to the root package.json to install it for some-package too
```

`bun install --block-exotic-subdeps` switches it on for one command, and `bunx` passes the flag
to its install. It is off by default.

The rule. A dependency is exotic when the version that a `package.json` declares for it is a git
repository, a GitHub repository or a tarball at a URL (`dependency::is_exotic_source`). `file:`,
`link:` and `workspace:` are not: upstream already has rules for those, without an option. With
the setting on, an exotic dependency is resolved only where the project asks for it:

- The package that declares it is part of the project: the root, a workspace, or a `file:` folder
  or tarball that they depend on (`Lockfile::foreign_declarer`, on top of the
  `is_local_declarer` that upstream has for its own rule about `file:` tarballs).
- `overrides` or `resolutions` of the root put the source there.
- The project asks for the same source itself, under any name: in the `package.json` of the root
  or of a workspace, in `overrides`, in a catalog or in `packageExtensions`
  (`Lockfile::names_exotic_source`). That is the way to accept what a package asks for. The note
  of the error names the entry, and `bun add github:someone/left-pad` writes one. It is the shape
  of `Lockfile::is_tarball_url_of_project`, with which upstream decides who gets the credentials
  of a tarball URL.

Everything else is refused, in two steps:

1. The resolver does not ask. `bind_row_without_manifest` is the one function that starts the
   clone, the `git ls-remote` and the download for a git, GitHub or tarball dependency, and the
   check is its first statement: a dependency that is not allowed stays unresolved, and nothing is
   printed yet. The tests count the requests that reach the git host, the GitHub API and the
   tarball server: there are none. That also holds for a version that the resolver tries first and
   that the tree does not keep, where an install without the setting downloads the tarball of a
   dependency that it then does not install.
2. `refuse_exotic_subdependencies` reports, once, on the tree that is left after the lockfile is
   cleaned and before anything is linked. `verify_resolutions` calls it first, so every path of
   `install_with_manager` to the linkers passes it, also the second resolve after a changed
   override. It reports a dependency that the install needs and that the project did
   not ask for. One that the resolver left unresolved. One that `bun.lock` has bound to the
   package of its own source, which is not resolved again: `--frozen-lockfile`, `bun ci` and
   `bun pm fetch` pass through here, with both linkers. And one that `bun.lock` has bound to
   another git or tarball package that no override names (`is_from_source`, which
   `refreshes_in_place` had inline).

What follows from the second step:

- An optional dependency that is refused is left uninstalled and the install goes on, as upstream
  does with a `file:` tarball that a registry package names.
- A peer takes the package of that name that another dependency brings into the tree, whatever
  its source. It is refused only if nothing provides it, which is known after the tree is made.
  An optional peer is never installed from its own source.
- A dependency of a version that dedupe drops is not in the tree, so it is not reported.
- When `bun.lock` has a package from before an override that now replaces the dependency, the
  note says so and names `bun update <name>`, which resolves the dependency again.

An override has to work without the source. The package of a git or tarball dependency has no
name until it is fetched, and upstream looks an override up by that name: it downloads the tarball
first and finds the rule after. With the setting on, `asked_version` looks under the name in the
dependency's key first, as npm does, so `"overrides": { "left-pad": "^1.3.0" }` replaces the git
dependency and the git host is never asked. The rule for the package's own name still applies
where that name is known. This is the one place where the setting changes more than a refusal,
and only for a dependency that it would refuse otherwise.

How this relates to oven-sh/bun#30340. That pull request (from this account, open since May) adds
the same option as a walk over the resolved packages. The package manager consolidation
(oven-sh/bun#44968) lists it under "Not taken" with the reason `checks after the fetch, fails
open`. Its thread has a design note of 2026-10-17 and a correction of 2026-10-18 that come to a
shape in three parts: the resolver refuses what a `package.json` declares before the fetch, the
linkers check what they are about to place, and a plain install resolves a stale row again. The
correction also fixes the surface and the rules: bunfig and a flag and no `.npmrc` key, git,
GitHub and http(s) tarballs only, and the project's word is what upstream's own rules already
take for it. This commit is the first part of that shape, written new on the resolver that
upstream has now. It takes no code from the pull request. Where the note says "the root names
the identical dependency", this commit compares the source and not the name, in the resolver and
in the check alike: with the name in the rule, `bun add <specifier>` worked or not by the name of
the package that came back, and a lockfile gave another answer than a fresh resolve.

Where it is not pnpm. pnpm decides by depth: only what an importer lists may be exotic. Here a
`file:` folder and a `file:` tarball of the project count as the project, an override and a
package extension are the project's word, and the project can accept a source by naming it. pnpm
trusts three GitHub repositories for runtimes (node, bun, deno). bun has no such dependencies and
trusts none.

Not in this patch, and what it means:

- A `bun.lock` row that binds a plain range to a git or tarball package. The setting reads what
  `package.json` files declare. A lockfile that is edited by hand, or by a pull request, to send
  `"lib": "^1.0.0"` to a tarball is not caught. That is the second part of the shape above (the
  check of what a linker places). The docs say that `bun.lock` has to be reviewed as before.
- The repair. A dependency that `bun.lock` has bound against the rule is an error, also an
  optional one, and a plain install does not resolve it again by itself. So `bun remove` of the
  entry that accepted a source is refused while a package still asks for that source, and
  `package.json` stays as it was.
- Auto-install (`bun file.ts` without `node_modules`). The dependencies of the packages that it
  resolves go through the resolver's check. A dependency that it reads from a `package.json`
  inside an installed package has no declarer in the lockfile and is not refused.
- `bun patch <name>` and `bun pm scan` download or link what `bun.lock` has without the second
  step: a package that was installed before the setting was switched on, and the dependencies of
  the security scanner.
- "The project asks for the same source" reads what is known before anything is resolved: the
  root, the workspaces, the overrides, the catalogs and the package extensions. The
  `package.json` of a `file:` folder or tarball does not count there. The committish is part of
  the source: `github:a/b` and `github:a/b#main` are two.
- A bundled dependency with an exotic specifier is refused like any other, as upstream does for a
  bundled `file:` tarball.
- A lockfile that is migrated from `pnpm-lock.yaml` holds pnpm's resolved references and not the
  specifiers that the packages declare, so the comparison of sources may not match there.
- An allow list, and a key in `.npmrc`. The way to accept a source is to name it.

What an install without the setting runs that it did not run before: one test of a flag in
`bind_row_without_manifest`, in `request_remote_package_ahead`, in `asked_version` and at the
start of `refuse_exotic_subdependencies`. With the setting on, the walk over the rows is one
pass, and the search for the declarer runs only for a row that is exotic.
Not measured: instruction counts and the size of the binary, from release builds of the base and
of this commit. The container had time for the debug build only. Not built: the targets other
than linux-x64. The change has no code behind a `cfg`.

`reject_local_tarball_of_remote_package` is now `reject_dependency_of_remote_package` and takes
the rule as text, so both refusals print through one function. Its old message is unchanged, and
the tests of that rule pass.

Tests: a `blockExoticSubdeps` block of 62 cases in `test/cli/install/bun-install.test.ts`, next to
the tests of upstream's rule for `file:` tarballs, and one case in `bunx.test.ts`. One local server
stands in for a tarball URL, a git repository over dumb HTTP and GitHub's tarball API, and records
each request. For each of the three sources: refused as the dependency of a registry package with
no request made and with the exact text on stderr, installed without the setting, installed as a
dependency of the project, installed when the root asks for the source too, left out when it is
optional, and refused from `bun.lock` with both linkers, with and without `--frozen-lockfile`.
Then peers (required, optional, provided by the project from the registry and from another
source, and two `bun.lock` files that are edited by hand), the same source under another name,
`overrides` and `resolutions` in both directions, a rule under the name of the package, a
`bun.lock` that has not followed a rule (and `bun update <name>` after it), `packageExtensions`,
a workspace, a catalog, a `file:` folder, a `file:` tarball, a dependency of a tarball URL
dependency, a version that dedupe drops, whitespace in front of the specifier, `bun add` in three
forms, `bun pm fetch`, the flag, and a value in bunfig.toml that is not a boolean. Every case that
installs is installed again from its `bun.lock`, plain and frozen from an empty cache. On bun
1.4.3 without the change, 38 of the 62 fail and the 24 that only install pass. The debug build
passes 3,442 tests of thirteen files of `test/cli/install`. Two more of `bun-install-git-deps`
run into the 5 second limit when the file runs whole and pass alone. Three of the source lints
run into the same limit with the debug build, and all 204 pass with the release build.

Files: `src/install/PackageManager/PackageManagerEnqueue.rs` (the gate in
`bind_row_without_manifest`, `refuse_exotic_subdependencies`, `is_from_source`, the lookup in
`asked_version`, `reject_dependency_of_remote_package`),
`src/install/PackageManager/PackageManagerResolution.rs`, `src/install/lockfile.rs`,
`src/install/dependency.rs`, `src/install/PackageManager/PackageManagerOptions.rs`,
`src/install/PackageManager/CommandLineArguments.rs`, `src/install/PackageManager.rs`,
`src/bunfig/bunfig.rs`, `src/options_types/schema.rs`, `src/runtime/cli/bunx_command.rs`,
`src/runtime/cli/mod.rs`, `docs/pm/cli/install.mdx`, `docs/runtime/bunfig.mdx`,
`docs/snippets/cli/install.mdx`, `docs/snippets/cli/bunx.mdx`,
`test/cli/install/bun-install.test.ts`, `test/cli/install/bunx.test.ts`.

The commit was written four times, with three read-only reviews of the finished commit between
them (nine, five and three reviewers, and one skeptic for each finding). 32, 14 and 7 findings
held up. The ones that changed the code: `bunx` took the new flag and dropped it. An override for
a git dependency was lost when its source told another package name than the key. The check of
`bun.lock` excused a row as soon as any rule existed for its name, and later as soon as a rule
named any git or tarball source. A refused peer did not stop the install before the linkers ran.
A refusal that the resolver printed for a version that dedupe then dropped failed an install
whose tree had nothing to refuse, which is why the resolver is silent now. The check did not run
after the second resolve pass of a changed override, which is why it is in `verify_resolutions`.
A rule under the package's own name was followed by the resolver and refused by the check. And
the rule for "the project asks for it too" went from a name and a source to the source alone.
Not taken up: auto-install, `bun patch` and `bun pm scan`, which are in the list above, and a
test for the path of `bun run` that drops an error of bunfig.toml (the key is read first, and a
value that is not a boolean leaves it on, by reading the code only). No design pass ran before
the code. The first version was written before the thread of #30340 was read, which has a design
note for this option. The versions after it follow that note.

The stack was rebased onto oven-sh/bun f33631841f6, three commits behind main: 73 patches,
nothing dropped, no conflict. `bun bd` does not build on main (ccb3611f2ad).
`src/jsc/bindings/BunPlugin.cpp` uses `JSC::SuspendExceptionScope` in
`evictOriginalOfCommonJSFile` (from oven-sh/bun#48617) and does not include
`<JavaScriptCore/FrameTracers.h>`, and in the debug profile no file in front of it in its unified
bundle does. The release lanes of CI compile it. A worktree of main without any patch of this
stack fails the same way, and that one translation unit compiles with the header. Nobody has the
fix yet. The next rebase onto main meets four conflicts, which a first rebase of today resolved
before the build error showed:

- `src/runtime/shell/states/CondExpr.rs` (the `[[ ]]` tests of 2026-08-20). Upstream's
  `on_stat_task_done` asks `stat_embedded_shell_operand` for an operand that the disk lacks. Keep
  the two stats, pass the paths of the task to it, and ask for each operand that is not empty.
- `src/runtime/webcore/Blob.rs` (`append` of 2026-08-29). Upstream calls `refuse_open_for_write`
  and `note_opened_for_write` around the open of the writer. Keep both, with `O_APPEND` in the
  flags. An append is not a whole write: `!append` for `note_opened_for_write` in the two fast
  paths, in `write_file.rs` and in `copy_file.rs`.
- `src/runtime/shell/builtin/mv.rs` (the empty operands of 2026-10-31). Both sides add a check at
  the start of `do_rename`. Keep both, the empty path first.
- `src/jsc/bindings/BunPlugin.cpp` (the in-source tests of 2026-11-09). In `keepPreloadModule`,
  keep `comesBack(key)` in the first condition, then upstream's check for a compiled module,
  then `rememberTestFile(key)`. This resolution was not built.

### 2026-11-13: `process.title` and `--title` set the title that `ps`, `top` and `pgrep` show

Node's documentation says: "Assigning a new value to `process.title` modifies the current value of
`ps`." In Bun on Linux and macOS an assignment changed only what `process.title` read back. `ps`,
`top`, `htop` and `pgrep` kept the command line that the process was started with, and
`bun --title=name` did the same. oven-sh/bun#44319 is open for it, and the compatibility page said
"Setting `process.title` is a no-op on macOS & Linux". On oven-sh/bun#14255 Jarred Sumner wrote:
"We cannot mark this issue as fixed until `process.title` does what it was designed to do". Now
the OS shows the title:

```js
// server.js
process.title = "api-server";
setInterval(() => {}, 1000);
```

```
$ bun server.js --port 3000 &
$ ps -o pid,args -p $!
    PID COMMAND
  41235 api-server
$ pgrep -f api-server      # reads the command line
41235
$ pgrep -x api-server      # reads the name, which top shows (Linux)
41235
$ bun --title=worker-7 job.js --queue mail &     # the same from the command line
```

How the OS gets it.

- Linux and Android. `/proc/<pid>/cmdline` is the block of memory in which the kernel put the
  arguments. The title is written over that block, as libuv's `uv_set_process_title` does: cut to
  the length of the block minus one, with the rest filled with NUL. So a title has the room of
  the command line that the process was started with. `prctl(PR_SET_NAME)` sets the name
  (`/proc/<pid>/comm`, 15 bytes), which `top`, `ps -o comm=` and `pgrep` without `-f` read.
- macOS. The same block, which `ps` and `pgrep -f` read. The room is the length of the block
  minus one byte for each argument, where libuv keeps one byte in all: `ps` reads as many strings
  as the process had arguments, and behind a title that fills the block it prints the
  environment. An empty title is written as one space, because `ps` skips leading NULs and then
  prints the environment too. Both rules are from oven-sh/bun#44318. `top` and Activity Monitor
  do not change. libuv sets the second with private LaunchServices calls, and this patch has
  none.
- FreeBSD. `setproctitle(3)`, as libuv does.
- Windows. Unchanged: the setter already set the title of the console, and `--title` still only
  stores the title.

The length of the block comes from the copies of the arguments that Bun makes when it starts, and
not from the block as it is at the first write: a native addon can have written into it since.
Where the copies do not pair with the arguments one to one, or the arguments do not lie one
behind the other, nothing is written, and `process.title` keeps what was assigned.
`process.argv`, `process.argv0`, `process.execPath`, crash reports and the restart of `--watch` and
`--hot` read the copies.

What a program can see besides `ps`. Node.js does each of these.

- `process.title` reads what the OS kept. A title that is longer than the room is cut, and
  `process.title` then reads the cut title. Before, it read back what was assigned, whatever the
  OS showed. `bun a.js` has a block of 9 bytes, so `process.title = "my-server"` reads back
  `"my-serve"`. `node a.js` has 10 bytes and keeps all 9. A cut inside a character reads back
  with U+FFFD at the end. A test file under a plain `bun test` has room for 8 bytes, and an
  executable of `bun build --compile` that is started as `./app` has room for 5. On Windows
  nothing is cut.
- The name of the process is cut with the title. `bun a.js` with the title `my-server-1` has the
  name `my-serve`, where the kernel would keep 15 bytes of it. Node.js passes the cut title to
  `prctl` too.
- What a Worker assigns stays in the Worker. Before, the title was one value for the process, so
  the main thread read what a Worker had assigned. Now a Worker reads the title of the process
  until it assigns one, and then its own. Neither the main thread nor the OS sees that. Node.js
  gives the setter only to the thread that owns the state of the process (`owns_process_state`
  in `src/node_process_object.cc`). The same holds for every VM that is not the main thread's: a
  Web Worker, the VM in which `bun build` runs a macro, the debugger's VM.
- A title ends at its first NUL.
- An empty `--title` sets no title. Before, `--title=` and `--title ""` set an empty one.
- A package that assigns `process.title` when it starts now renames the process: npm and the
  server of Next.js do. `pgrep -f "bun server.js"` no longer finds a Next.js server that was
  started that way, and `pkill bun` misses it.
- libc keeps the name of the program as a pointer into the block. After a title is set,
  `program_invocation_short_name`, the prefix of a loader error and the default tag of
  `syslog()` show bytes of the title.

Where it lives. The title had two writers that stored it and told the OS nothing: the setter
(`set_title` in `node_process.rs`) and the arm of `--title` in `Arguments.rs`. A call to the OS
in each would be two places to keep equal, and a third writer could skip it again. So the stored
title is now private to a small module, `cli::process_title`. Its `set` is the only function that
can change it, and `set` is what calls `bun_core::set_process_title`. A writer that stores the
title and does not show it does not compile. The readers keep their text: the old name,
`Bun__Node__ProcessTitle`, is now a handle that can lock the title for reading and nothing else.
"Which VM may set it" is answered one layer up, in the setter in `BunProcess.cpp`: a VM that is
not the main thread's keeps the string in a slot of its own `Process` object, and the getter
reads that slot first. The test is `Bun__isMainThreadVM()`, the one that `process.execve` has,
and not "is this a Worker": the VM in which `bun build` runs a macro and the debugger's VM are no
Workers, and they do not own the title either. A macro of `bun run` runs in the main VM, and its
assignment is the main VM's.

Two more things changed with it.

- `process.memoryUsage().rss` on Linux. `getRSS` reads `/proc/self/stat`, where the name stands
  in parentheses in front of the numbers, and it looked for the first `)`. With the title
  `app (dev) main` it read the wrong field. It now looks for the last one, as libuv and the two
  other readers of that file in Bun do. The same misreading was reachable before through an
  executable whose file name has a `)`.
- `clippy.toml` bans `std::env::args` and `std::env::args_os`. libstd reads the arguments from the
  block each time, so after a title is set they give bytes of the title. `bun_core::argv()` has
  the copies. The two places that may call them say so: `argv_storage`, which makes the copies,
  and the `main` of the sema tool, which is a program of its own. The compile loop of the fuzzer
  now asks `bun_core::argv()`.

Earlier work, and what is whose. Eight pull requests tried the OS write before, and none was
turned down for its design. This commit takes from four of them:

- oven-sh/bun#44318 by tnrich, which its author closed after a month without a review: the helper
  that measures the block once and behind the copies, the two macOS rules, and the order of the
  writes on macOS. Its author ran it on macOS arm64. tnrich is a co-author of this commit.
- oven-sh/bun#34618 (this account's, closed by the stale sweep): the Linux rule, the length of
  the block minus one.
- oven-sh/bun#33842 and oven-sh/bun#39673 (this account's, the second is open): the slot on
  `Process` for the title of a VM that is not the main one. #39673 fills it behind
  `isWorkerVM()`. Here the test is `Bun__isMainThreadVM()`, so the VM of a `bun build` macro and
  the debugger's VM have the slot too. This commit is the `process.title` half of #39673.

New here: the private store with one writer, the title that is stored as the OS kept it, the
name that is cut with it, the FreeBSD arm, the length of the block from the copies, the fix of
`getRSS` and the ban in `clippy.toml`.

A question for whoever takes this. On oven-sh/bun#28051 Jarred Sumner wrote: "Don't set the
threadname when you set the process title, just the process title." That pull request called
`pthread_setname_np` on macOS and `prctl(PR_SET_NAME)` on Linux. Its next version took out the
first and kept the second, and no review followed. This commit calls no `pthread_setname_np`. On
Linux it does call `prctl(PR_SET_NAME)`, which is the call that names a thread: the name of the
main thread is the name of the process (`/proc/<pid>/comm`), and it is what `top`,
`ps -o comm=` and `pgrep` without `-f` show. Node.js sets it. Only the main thread reaches the
call: the setter stops every other VM, and a debug assertion checks that the caller is the
thread group leader. If the sentence is meant to cover this call too, it is one statement in
`bun_core::set_process_title`, and the `comm` assertions of the tests go with it. `ps -o args=`
and `pgrep -f` follow the title without it. A second part of the same question: the name is cut
with the title here, as in Node.js. To give the name 15 bytes of the title that was asked for is
one more line, and it is not what Node.js does.

Not in this patch.

- The name in macOS Activity Monitor. The comment in `node_process.rs` that points at libuv's
  `darwin-proctitle.c` stays for it. No open issue tracks it: #14255 is closed, and #44319 is
  about `ps` and `pgrep`.
- An assignment of a value that is not a string. Bun ignores it, where Node.js sets
  `String(value)`, and for a Symbol clears the title and throws. In a Worker Node.js keeps the
  value as it is. oven-sh/bun#44556 (open) has the first change, and the descriptor of
  `process.title`, which is an accessor in Bun and a data property in Node.js. It edits the lines
  under the new check in the setter, so the two meet there.
- `--title=` as an error. Node.js refuses `--flag=` for every option that takes a value (exit 9),
  and takes `--title ""`. Bun's parser gives both to `Arguments.rs` as one empty value.
  oven-sh/bun#32622 (open) puts the rule into the parser, where the two can be told apart. An
  earlier version of this commit refused both forms, which stopped `bun --title "$EMPTY" app.js`,
  a command that starts under Node.js and under Bun 1.4.3.
- `bun --title=x` on Windows stores the title and does not set the console's. Only the setter
  does that, as before. Since oven-sh/bun#49254 took libuv out of Windows, that half is in Rust
  upstream (`bun_sys::windows::console_title`), and at the rebase of 2026-12-02 this commit was
  fitted to it: the setter sets the title of the console and then stores it through
  `process_title::set`, and the first read without a title keeps the title of the console through
  `process_title::get_or_cache`, the one other writer of the stored title.
- The other things that a Worker can still do to the whole process: `process.chdir()`,
  `process.umask(mask)`, `process.setuid()` and its family, `process.abort()`. #39673 has them.
- `uv_set_process_title` and `uv_get_process_title` for native addons on Linux and macOS. They
  still end the process with "unsupported uv function".
- `NODE_OPTIONS=--title=x`, which Node.js reads and Bun does not, and
  `new Worker(file, { execArgv: ["--title=x"] })`, which Node.js refuses and Bun ignores.

What it costs.

- A process that never sets a title runs none of the new Rust code. With gdb breakpoints on
  `set_process_title`, `os_argv_block`, `process_title::set` and `set_title`, `bun -e 0` on the
  debug build hits none of them. A script with ten assignments hits each ten times, and
  `--title=x` hits the first three once each. `main` and `init_argv` are untouched, and the block
  is measured at the first write (a `Once`).
- A read of `process.title` has one more load and one more branch: the getter looks at the slot
  of its `Process` first. `Process` grows by one pointer.
- `Arguments::parse` tests for `--title` with the `if let` that was there. Its body is now a
  test for an empty value and a call, where it was a lock and a copy inline.
- One assignment on the main thread: one `prctl(PR_SET_NAME)` on Linux, and a write of the whole
  block, which has the length of the original command line. gdb with `catch syscall prctl` sees
  10 such calls on the main thread for 10 assignments, one for `--title=x`, and none on any
  thread for `bun -e 0`. The allocations are the two that were there: a copy of the title as
  UTF-8, and the previous title is freed. A title that is cut is also shrunk to what is kept.
  That part is from the code, not measured.
- An assignment in a Worker no longer calls into Rust and no longer copies the title as UTF-8.
  The slot keeps the string that was assigned, so the assignment allocates nothing. A Worker that
  assigns ten titles hits none of the breakpoints, and the process makes the same 13
  `prctl(PR_SET_NAME)` calls as with a Worker that assigns none: one for each thread that names
  itself at its start, none on the main thread.
- The AOT compiler's table of built-ins is untouched. A first version of this commit kept a
  Worker's title as a data property on its `process`, as Node.js does, and the row of
  `process.title` then had to say that the setter defines a property and that the getter returns
  anything. A review measured that: `bun check --aot --explain=trim` kept 119 features where it
  kept 20 for a server that sets a title. The slot costs a Worker the raw value (`42` stays
  ignored where Node.js keeps the number) and keeps the row as it is.
- Not measured: instruction counts and the size of the binary. They need release builds of the
  base and of this commit, and the container had time for the debug build only. Only gdb was
  there to count with: no strace, perf or valgrind.

Tests.

- `test/js/node/process/process.test.js` has 18 tests of the title. Each starts processes of its
  own. On Linux they read `/proc/self/cmdline` and `/proc/self/comm`. On macOS they read
  `ps -ww -o command=`, and one asks `pgrep -f`, which is what #44319 asks. The cases:
  - a title and then a shorter one, with the whole block compared: the title, then NULs, and the
    length of the block unchanged;
  - a title of 4096 bytes, which reads back as the room, with `/proc/self/environ` the same before
    and after: the environment lies right behind the block;
  - the same title from `BUN_OPTIONS`, with the first variable of the environment still there;
  - a command line of 7 bytes (`argv0: "b"`), where the title and the name are cut to 6 bytes on
    Linux and 5 on macOS;
  - a title that is cut inside a character: two processes whose rooms differ by one byte, so
    that one of the two cuts it there;
  - an empty title and one with a NUL, with a variable in the environment that the output must
    not show;
  - `process.argv`, `argv0`, `execArgv` and `execPath`, read for the first time after the title
    is set and compared with the command of the test, and a child that starts with its own title;
  - a `--watch` restart behind `process.title` and behind `--title`: the first run shows the
    title, and the second has the arguments and the command line of the start;
  - `process.memoryUsage().rss` with the title `app (dev) main`;
  - `--title=x`, `--title x`, `bun run --title=x` and `BUN_OPTIONS`;
  - `--title=` and `--title ""`, which start under the command line of the start;
  - a macro of `bun build` that assigns a title: `bun build` runs it on one of its own threads, in
    a VM that is not the main thread's. The command line and the name of the process stay, and
    so does the name of that thread.
- On bun 1.4.3, 15 of the 18 fail. Two of the three that pass guard what must not change, which
  1.4.3 does not change either: the four values of `process`, and the macro. The third is the
  test that assigned titles with characters outside ASCII inside the test runner. It now does
  that in a child, because the runner's own title has the room of the runner's command line.
- `test/js/node/worker_threads/worker_threads.test.ts`: a `node:worker_threads` Worker and a Web
  Worker read the title of the process, follow a later title of the main thread, and keep what
  they assign. A second Worker that starts after that reads the title of the process. The main
  thread's title, the command line, the name of the process and the name of the Worker's own
  thread stay. Both fail on 1.4.3.
- Node's `test/parallel/test-setproctitle.js` (v26.3.0) is vendored unchanged. It sets the title
  and looks for it in `ps`. It fails on 1.4.3 and passes here.
- `compile/CompileExecArgvDualBehavior` in `test/bundler/compile-argv.test.ts` now also reads
  `/proc/self/cmdline` of an executable that was built with `--title`. That fails on 1.4.3.

The files that already had tests of the title, on the debug build: `process.test.js` (216 pass,
with one failure that is the container's: it has Node.js v26.3.0 and the test asks for
v26.12.1), `worker_threads.test.ts` (166), `compile-argv.test.ts` (15),
`system-library-calls.test.ts` (36), `regression/issue/23183.test.ts` (2),
`test/aot/title-a-process-starts-with.test.ts` (1), `test/aot/compile-exec-argv.test.ts` (5), and
the vendored `test-process-title-cli.js`, `test-trace-events-metadata.js`,
`test-worker-unsupported-things.js` and `sequential/test-process-title.js`.
`cli/test/isolation.test.ts` passes 153 in one run and 152 in two: there the `bun test` that it
starts loads every built-in module in 5.3 s with the debug build, and has 5 s. The 18 tests of
the title and the two Worker tests also pass with `BUN_JSC_validateExceptionChecks=1` in the
environment of the runner and of the processes that it starts. Apart from this file, which
oven-sh/bun does not have, the commit cherry-picks onto oven-sh/bun main (a62cc285621) without a
conflict (`git merge-tree`). The result was not built: see below.

Not run, and not checked.

- macOS, FreeBSD, Android and Windows. The container is Linux x64. `bun_core` and `bun_runtime`
  type-check for `aarch64-apple-darwin`, `x86_64-unknown-freebsd`, `aarch64-linux-android`,
  `x86_64-pc-windows-msvc` and `x86_64-unknown-linux-musl`. The macOS arm has the rules of #44318,
  which its author ran on macOS arm64. The text of the arm here is new and was never run, and
  neither was the macOS branch of the new tests, `pgrep -a -f` among them. No CI lane runs
  FreeBSD. The first thing to do with this commit upstream is to run the new tests on the macOS
  lanes.
- Release builds, so no sizes and no instruction counts (above).
- The one place that `clippy.toml` now sends to `bun_core::argv()` is compiled only for the
  fuzzer (`cfg(bun_fuzzilli)`). It type-checks with that cfg set
  (`RUSTFLAGS=--cfg=bun_fuzzilli cargo check -p bun_runtime`). It was not built and not run.

How it was made. A design review ran before the code. It picked the shape above, one writer that
owns the call to the OS and a check for the VM in the setter, over a call to the OS at each of
the two writers. A review of the finished commit then asked for a rework, and this is the
reworked commit. It raised 15 points, and all 15 are taken up:

- `--title=` as an error is out (above). It was not needed for the title to reach the OS.
- A Worker's title is a slot and not a data property, and the row of the AOT table is as it was
  (above). The design review had picked the data property.
- The block is measured from the copies. The first version measured it with `strlen` at the first
  write, and a program whose addon had taken the NUL off the last argument would have had the
  title written into its environment.
- Two additions that no target and no caller reached are gone: a second check for the VM in
  `set_title`, and an arm of `set_process_title` for a platform that Bun does not build for. A
  new platform now fails to compile there.
- Six tests were too weak. One compared values that were cached before the title was set, and
  could not fail. The `--watch` test passed on a bun without the change. No test read the
  environment behind the block, no test had a block shorter than the name of a process, macOS had
  one way to look and not the one of the issue, and no test had a VM that is neither the main one
  nor a Worker.
- The comments are one line each and link to the lines of Node.js and libuv that they speak of.
  Two of them said "as in Node.js" and "as libuv does" about things that are not so.
- The docs line and the commit message now say what each OS shows and what was run.

Two parts of those points are not taken: the review would drop this entry from the commit, since
the file is not in oven-sh/bun, and the fork keeps each entry with its commit. And it would ask
for #14255 to be opened again for Activity Monitor, which this fork does not do upstream.

A second read of the reworked commit, of the source and of the tests, found no defect and
changed six small things:

- `os_argv_block` gives no block when the number of copies is not the number of arguments.
  Nothing reaches that today. Without it the length would be 0 there, and the write would run
  over the end.
- The debug assertion of the Linux arm asks the kernel for the thread. It asked Bun's cache,
  which a `fork` leaves stale.
- `ps` runs with `-ww`, and a `ps` that fails now fails the test. Before, it read as an empty
  title.
- The fixture of the two `--watch` tests ends its process when it throws, where `--watch` would
  wait for the next change, and the tests kill a watcher that is left.
- The test of the cut character ran one process, and the parity of the room decided whether the
  cut was inside a character. It now runs both parities.
- The fixture of the Worker test lost two branches that never ran: a Web Worker has `parentPort`
  too.

Rebase notes. The stack is on oven-sh/bun 7f964e69651: 74 patches before this one, nothing
dropped. When this run synced, main was d0f4fdd65fb, nine commits ahead, and `bun bd` did not
build there. `src/jsc/bindings/BunPlugin.cpp` uses `JSC::SuspendExceptionScope` and does not
include `<JavaScriptCore/FrameTracers.h>`: oven-sh/bun#48617 added the include with the use, and
oven-sh/bun#48677 (ccb3611f2ad) took the include out. In the debug build no file in front of it
in its unified source has the header. Upstream's own file fails the same way with only
upstream's five files in front of it, so it is not a patch of this stack. oven-sh/bun#48722 and
oven-sh/bun#48812 are open with the fix. 7f964e69651 is the newest commit that has the include,
and it builds. At the push, main is a62cc285621, 20 commits ahead of 7f964e69651. Its
`BunPlugin.cpp` is the same file, and it was not built again. The rebase onto 7f964e69651 met
the four conflicts that the entry of 2026-11-12 lists, and they are resolved as it says:

- `src/runtime/shell/states/CondExpr.rs`: `on_stat_task_done` takes the paths of the task beside
  the two stats, and asks `stat_embedded_shell_operand` for each operand that the disk lacks and
  that is not empty.
- `src/runtime/webcore/Blob.rs`: upstream's `refuse_open_for_write` and `note_opened_for_write`
  around the open of the writer, with `O_APPEND` in the flags. An append is not a whole write, so
  `note_opened_for_write` gets `!append` in the two fast paths, in `write_file.rs` and in
  `copy_file.rs`.
- `src/runtime/shell/builtin/mv.rs`: both checks at the start of `do_rename`, the empty path
  first.
- `src/jsc/bindings/BunPlugin.cpp`: `comesBack(key)` in the first condition of
  `keepPreloadModule`, then upstream's check for a compiled module, then `rememberTestFile(key)`.

On the stack as it is pushed, these pass on the debug build: `bunshell.test.ts` (767, with the
`[[ ]]` file tests), the shell commands `cp` (18), `ls` (34), `mkdir` (8), `mv` (20), `rm` (18)
and `touch` (5), `bun-write.test.js` (118), `filesink.test.ts` (87) and the in-source tests of
`bun-test.test.ts` (32). `cp`, `ls` and `bun-write` ran with `--timeout 30000`: a few of their
tests take 5 to 7 s with the debug build. Two of the files did not pass every time. One run of
`filesink.test.ts` in six had a failure: the check for a leaked descriptor of one case counted
12 where it started with 11. And the rest of `bun-test.test.ts` passes too (307 in all), but in
one run of three a case that takes 4.8 s alone took 5.05 s, and it has 5 s. The source lints
(204) pass with the released binary, as the fork's workflow runs them, and so does the bun-types
test (30, the bindgen case with the engine's generators in reach, as the workflow fetches them).

`test-aot.test.ts` passes 24 of 26, the two in-source cases among them. The two that fail, fail
the same way on a build of the stack without this commit, which was made to find that out:

- `a matcher after .resolves or .rejects waits for a pending promise`. Under a failing `expect`,
  `bun test --aot` prints one stack frame less than `bun test`.
- `a build error`. `bun test --aot` of a file whose import does not resolve ends with a SEGV in
  the AOT linker in most runs: 4 of 5 without this commit, 8 of 10 with it. The function of
  `JSC::AOT::Typed::LinkFlow` under which it happens changes from run to run. The frame on top
  is the debug check of hash table iterators (`WTF::removeIterator`), which trips when one
  thread changes a map while another holds an iterator of it. A run that does not crash names
  the import, as the test expects.

Whether 7f964e69651 alone has the two was not checked: that takes a build of upstream's tree
without the stack. Upstream's CI passed at that commit (build 140544), and no annotation of the
build names the file. CI has the profiles release, asan and hardened, and no debug build.

For a later day: `bun run rust:clippy` has three findings in `bun_runtime`, each in lines that an
earlier patch of this stack changed: `cli/test/GlobalSetup.rs:490` (2026-10-31, `globalSetup`),
`shell/builtin/export.rs:99` (2026-10-31, `"$VAR"`) and `api/JSBundler.rs:2300` (2026-11-07,
`build.resolve()`). The workflow that runs clippy runs on pull requests only, so the fork does
not show them. This commit adds none. Also for a later day: the two cases of `test-aot.test.ts`
above, on a build of 7f964e69651 alone, to know whether they are upstream's or the stack's.

Files: `src/bun_core/util.rs` (`os_argv_block`), `src/bun_core/Global.rs`
(`set_process_title`), `src/runtime/cli/mod.rs` (`process_title`), `src/runtime/cli/Arguments.rs`,
`src/runtime/node/node_process.rs`, `src/jsc/bindings/BunProcess.cpp` (`processTitle`,
`setProcessTitle`, `getRSS`), `src/jsc/bindings/BunProcess.h`, `clippy.toml`,
`src/runtime/cli/fuzzilli_compile_loop.rs`, `src/sema/standalone/main.rs`,
`docs/runtime/nodejs-compat.mdx`, `test/js/node/process/process.test.js`,
`test/js/node/worker_threads/worker_threads.test.ts`,
`test/js/node/test/parallel/test-setproctitle.js` (new, from Node.js),
`test/bundler/compile-argv.test.ts`.

### 2026-11-15: `cut` shell builtin

One more line of the list in oven-sh/bun#9716 ("commands that we should implement as builtins in
the Bun shell"). A machine with Windows and no coreutils answered `bun: command not found: cut`.
Now the shell has a `cut` of its own.

```ts
import { $ } from "bun";

const names = await $`cut -d: -f1 /etc/passwd`.text();
await $`git branch | cut -c3-`; // branch names without the two marker columns
await $`cut -d, -f1,3 --output-delimiter=${"\t"} data.csv | sort -u`;
```

`cut -b LIST | -c LIST | -f LIST [-d CHAR] [-s] [-n] [-z] [--complement]
[--output-delimiter=STRING] [file ...]` prints the selected bytes, characters or fields of every
line.

- A `LIST` is made of `N`, `N-M`, `N-` and `-M`, separated by commas or blanks. What is selected
  is printed once and in the order of the line, whatever the order of the list.
- `-f` splits at a tab or at the character of `-d`. A line without the delimiter is printed whole,
  or not at all with `-s`.
- `--output-delimiter` joins the fields, and for `-b` and `-c` it stands between the ranges of the
  list. Ranges that overlap are one range, and ranges that only touch stay two
  (`cut -b1-3,4-6 --output-delimiter=:` prints `abc:def`).
- Operands are read one at a time, stdin for none and for `-`. A last line without a newline gets
  one, also in front of the next file. A file that cannot be read is reported when its turn
  comes, the exit code is 1, and the other operands are still cut.
- A stdout that fails with anything but a closed pipe is reported
  (`cut: write error: No space left on device`), and the exit code is 1 for both, not the errno.
- Text is UTF-8, and the locale is not read. `-c` counts characters (`cut -c2` of `héllo` is
  `é`), `-d` takes one character, and `-n` keeps `-b` from splitting a character (it goes with
  its last byte, as POSIX says). A byte that is not part of a well-formed sequence is a character
  of its own, so a file in Windows-1252 keeps its columns. That is GNU cut since 9.11 in a UTF-8
  locale. GNU cut 9.7, which this machine has, counts bytes for `-c` and ignores `-n`.

What it prints is what GNU cut prints. 54 rows of `cut.test.ts` are output that `/usr/bin/cut` of
GNU coreutils 9.7 gives for the same arguments and input, among them the corners: an empty
`-d` or `--output-delimiter` is the NUL byte, and with a delimiter that is the line terminator
(`cut -d $'\n' -f2`) the lines of a file are the fields of one record. One case runs the 54 rows
through the `cut` of the system where that is GNU cut 9.7, as it is on this machine, and is
skipped elsewhere. So "GNU" is a claim about those rows. Where the builtin differs, and a row
says so:

- The options come in front of the operands, as in POSIX and in every builtin of the shell.
  `cut file -f1` reads a file named `-f1`. GNU cut takes options anywhere.
- A long option is written in full. GNU cut takes `--delim=:`.
- A bad list or delimiter has GNU's message without its "Try 'cut --help'" line. A bad option
  has the message of the other builtins (`cut: illegal option -- q`).
- `-w` (BSD) is reported as not supported.

Off by default on Linux and macOS. `cut` is in `posix_disabled` beside `cat` and `cp`. There the
name runs the program of the system, and the builtin runs when the process starts with
`BUN_ENABLE_EXPERIMENTAL_SHELL_BUILTINS=1`. On Windows the builtin is the default. The rule is
upstream's, from oven-sh/bun#10174 for `cp` ("Not all options are supported so it is only enabled
on Windows right now"), and it is a comment at `posix_disabled` now. The first version of this
commit had the builtin on everywhere. A review of it ran `cut c.txt -d: -f1` and `cut --delim=:`,
which work with cut(1) and failed with the builtin in its place, and that settled it.

How it is built. One file, `src/runtime/shell/builtin/cut.rs`, one row in the `shell_builtins!`
table and one `ReaderTag` with its three arms in `IOReader.rs`. It follows `cat.rs` for the
streaming (`chunks_queued`, `chunks_done`, `awaits_write`, `reader.resume()`) and `wc.rs` for the
operands. The option walker of `sort` and `uniq` is a file of its own now
(`builtin/arg_parser.rs`, in the commit of 2026-09-06), so this commit takes no code from
another builtin. It still needs the commit of 2026-08-15 (`wc`) under it, for the read of a file
that cannot be polled.

Tests. `test/js/bun/shell/commands/cut.test.ts` has 124 cases. They run with an empty `PATH`, so
that only a builtin can answer. The flag is read once from the environment of the process, so on
Linux and macOS the file runs itself again in a child that starts with the flag, and the one case
of the outer run is that the child passes. On a build of the stack without this commit 119 of the
124 fail. Besides the table: text that is not UTF-8 (seven rows), inputs larger than a pipe, a
reader that ends first (`yes abc | cut -b2 | head -n 2`), 100,000 `-` operands in one command
(the first version took one native frame for each and ended the process with a SEGV near 2,200),
`> /dev/full` and `2> /dev/full`, a stdin that is a directory, the stdin of the process shared
by several `cut`, `bun exec` and a `package.json` script under `--shell=bun` with an empty
`PATH`, the count of open descriptors after 100 more runs, and the pause of the reader: with a
next stage that never reads, `cut` takes less than a quarter of 16 MB from its stdin. All pass on
the debug build and on a release build with the change, and the other shell test files pass as
before. `bun run rust:clippy` passes for the workspace. The release binary is 24 KB larger
(156,563,760 to 156,588,336 bytes, Linux x64).

Not done, and known.

- Windows and macOS did not run: this run has Linux x64 only, and the fork's workflows run no
  test of the runtime. Windows is the one platform where the builtin is the default. The code is
  type-checked for it: `bun run rust:check-all` passes for the 12 targets of CI.
- `.kill()` and `.timeout()` do not end a `cut` that waits for a file operand (a FIFO, or
  `/dev/stdin`). It is so for every builtin that opens its operands: see the list below.
- `cut` of a regular file with stdout captured reads the file to its end in one task of the
  event loop, so timers wait that long. Also below.
- Options behind operands, long options by a prefix, `-w`.

`tee` was written with `cut` and is not in this commit. The review measured it: `tee` wrote its
files with a blocking write on the thread of the shell, and into a FIFO whose reader started two
seconds later the timers of the program stood still for 2,021 ms, against 26 ms for a `>`
redirect of a builtin. A `>` redirect opens its file with `bun_io::open_for_writing_impl` and
writes through an `IOWriter`, which polls a FIFO and a socket (oven-sh/bun#34696). `tee` has to
do the same for every operand, and on Windows every write of a builtin goes through the async
writer, so there it is not a choice. Also from the review: a stdout that fails with anything but
a closed pipe must not stop the copy to the files, a file that fails must be reported when it
fails and not at the end of stdin, `-i` needs the Ctrl+C guard that an external command gets,
and `bun test 2>&1 | tee test.log` is a bad first example, because a pipeline has the exit code
of its last command and `tee` hides the failed test run. `tee.rs` with 28 tests is kept for a
later day.

`sleep` was the first plan for a second builtin and does not exist either. A builtin that sleeps
needs a timer on the event loop. The JS event loop has `EventLoopTimer`, which needs a tag of
its own. `bun run` and `bun exec` run on the mini event loop, which has no timers on POSIX (the
uSockets timer is built for libuv only), and its owner would have to tick with a timeout. A task
of the work pool that sleeps holds one of its threads for the whole time, and `node:fs` shares
that pool. Where the timer lives is a decision of its own.

Defects that the review found in the layer under the builtins. They are older than this commit,
they are not fixed in it, and the fork has no issue tracker, so here they are:

- `Interpreter::kill` ends the stdin of a builtin and nothing else that it reads. The reader of a
  file operand is private in `cat.rs`, `wc.rs`, `head_tail.rs`, `sort_uniq.rs` and now `cut.rs`.
  With a FIFO that a writer holds open for 8 seconds without a byte,
  ``await $`head -n 1 fifo`.timeout(300)`` settles after 8,030 ms. The fix is one slot on
  `Builtin` that `Cmd::builtin_stdin` returns too, in the commit of 2026-09-15. And a FIFO that
  no writer has opened stops the thread of the shell in `open()`, for good.
- The read of a file that cannot be polled (`IOReader::run_unpolled_read`, from the `wc` commit)
  reads to the end of the file in one task. With stdout captured nothing pauses it: the program
  gets no timer turn for a file of 200 MB, and `/dev/zero` never ends. It should give the loop
  back after about 1 MB, as `yes.rs` does.
- `head` and `tail` never pause their reader (`awaits_write` is `false` for them), so what they
  queue for a stdout that is slow has no bound.
- A stdout that fails gives another exit code in every builtin, and no message. `> /dev/full`
  ends `cat` with 28 (the errno), `echo` with 65508, `sort` with 2, and `seq`, `wc`, `uniq` and
  `head` with 1. `cut` takes 1 and says why. oven-sh/bun#32278 and oven-sh/bun#40033 are open
  for `cat`.
- `sort -o` opens its output without `refuse_shell_redirect` and `note_shell_redirect`, the two
  calls that keep the embedded files of a compiled executable right.
- `which cut` answers for `PATH`, also where the builtin is what runs. It is so for all builtins.
- The same question as for `cut` is open for `wc`, `head`, `tail`, `sort` and `uniq` of this
  fork, which are on everywhere: `uniq f.txt -c` writes a file named `-c` and exits 0, where
  uniq(1) counts. They belong in `posix_disabled` by the rule above, or they need options behind
  operands first.

Designed and not built: middleware for `Bun.serve`. The first plan of this day was
oven-sh/bun#17608 (93 thumbs-up, the most wanted open `Bun.serve` request, no maintainer comment,
no pull request). A design review of it took 4.7 hours. Its result is a plan for several days, so
nothing of it is in this commit. What it found, for whoever builds it:

- The wrappers that the issue's comments post, and a wrapper made inside `ServerConfig::from_js`,
  reach 8 of the 23 places where a route answers a request. A static `Response`, a `Bun.file`, a
  `{ dir }` route, an HTML import with its chunks and the built-in 404 answer without JavaScript.
  An authentication middleware that skips `"/admin": adminHtml` fails open.
- Every route of HTTP/1, 2 and 3 is registered through three functions of uWS
  (`HttpContext::onHttp` in `packages/bun-uws/src/HttpContext.h`, and its twins in
  `Http2Context.h` and `Http3Context.h`). A gate there runs the chain in front of every route,
  the dev server's and any later one. The gated handler is chosen when a route is registered, so
  a server without middleware runs the code that it runs today.
- The contract: `middleware: fn | fn[]`, each `(request, server, next) => Response`, the first of
  the array outermost. `next()` resolves to the Response of the rest of the chain, or to
  `undefined` when Bun wrote the answer itself (a static route, a file, an upgrade). To return
  nothing without a call of `next()` is a TypeError for the `error` handler: it fails closed. A
  second `next()` rejects.
- What makes it large: `next()` after an `await` has no uWS request any more, so the request is
  saved (an owning copy of the head) and routed again, with the state of the router saved around
  the nested `route()`. The review counts 2,200 to 3,200 lines in about 40 files, and asks for
  seven measurements, the first of them that the code of a server without middleware is the same
  to the byte.

Rebase notes. 76 patches onto oven-sh/bun ed436333444, which is 70 commits after the base of
2026-11-14 (7f964e69651). The build of upstream works again: oven-sh/bun#49013 has the include
that `BunPlugin.cpp` lacked. Nearly all of the 70 commits change who owns what in the Rust code:
the VM, the event loop and the test runner are shared and their fields are cells, scopes and
tests of the runner are ids, the environment of a shell command is an owned value, S3 callbacks
are owned closures, a descriptor is owned by a `File`, pool tasks of the shell are `PoolTask<T>`.
39 of the 76 patches had conflicts and were ported by hand. The other 37 applied without one,
and four of those needed a line for the compiler (below). Nothing is dropped. One part of one
patch is: `--watch-path` (2026-09-24) carried a fix for the key of `fs.watch()` handles on
Windows, upstream has the same since oven-sh/bun#48960, and the commit message and the entry say
so now.

- After the rebase `cargo check` found six errors in five patches, each fixed in its patch:
  `hot_reload` is a cell and the VM is shared (`.env` restart), a local named `jest`
  (`--reporter=json`), `uws_loop_ref()` is `uws_loop()` (`eventLoopUtilization`), `pack_bump()` is
  `cli_arena()` (`publishConfig`), a `mut` that is not needed (trusted publishing).
- Two tests of the stack follow upstream now. The `append` tests of `filesink.test.ts` use the
  descriptor check of the file, which replaced the one of the harness. One case of
  `archive.test.ts`: with a glob, tar and zip now make symlinks last, as without one, so a file
  "through" a symlink of the same archive lands in a directory (plain upstream gives the same
  for the tar).
- Where a port is more than a port (for a reader who takes one of these patches):
  `--last-failed` keeps its state in a `Cell<Option<Box<..>>>` beside upstream's `timings`.
  `kill()` of a shell command asks `this_value` where it had a flag. `globalName` is parsed in
  `LinkerOptions::new`. `globalSetup` turns two `OnceCell` fields of the test isolation state
  into `JsCell<Option<..>>`, because it sets them a second time. The zip patch has an enum where
  upstream has two flags. `build.resolve()` has a new accessor `BundleV2::has_ssr_transpiler()`.
  `--filter '[rev]'` reads a resolver entry as `&'static Entry`. The S3 copy is an owned closure.
  A background job of the shell owns its environment as `AliasableBox<ShellExecEnv>`.
- The three findings of `bun run rust:clippy` that the entry of 2026-11-13 lists are fixed, each
  in its patch (`globalSetup`, `"$VAR"`, `build.resolve()`). Clippy passes for the workspace.
- A trap for the next rebase: the assert on `task_tag::COUNT` in `src/runtime/dispatch.rs`. When
  upstream and a patch both raise it by one, git merges the line without a conflict and the
  number is wrong. It is 89 now.
- What ran afterwards. The debug build and a release build link. The 118 test files that the
  stack adds or changes ran on the debug build, and 109 of them on the release build (12,267
  cases pass there, two fail: the host's `node` version, and one case that clones from GitHub
  while the name did not resolve). On the debug build the failures are twelve database cases of
  this machine (as on 2026-11-14) and cases that fail on a debug build of plain upstream as well:
  the `--aot` ones below, `--parallel: each worker has a unique JEST_WORKER_ID` (one run of five
  on both builds), three `glob.scan` cases at their 30 seconds in this large tree, and the one
  case of `shell-load.test.ts`. The source lints (204) and `cargo fmt --all --check` pass, and
  the fork's three workflows were green for the push of the rebased stack.
- Only the tip of the stack was built. Whether each of the 76 commits builds alone was not
  checked: that is a build per commit. The tip type-checks for all 12 targets of CI
  (`bun run rust:check-all`: Linux with glibc and musl, macOS, Windows, Android and FreeBSD), so
  the Windows and macOS lines of the ported patches compile. They did not run.

A crash of upstream, seen on the way and not fixed here. `bun test --aot` of this file ends with a
SEGV on a debug build of plain upstream main (ed436333444, WebKit b00aff56c903), four runs of
four, and a file with `expect(1 + 1).toBe(2)` alone does not:

```ts
import { test, expect } from "bun:test";
const log = (line: string) =>
  require("node:fs").appendFileSync(process.env.GS_LOG!, line + "\n");
test("a", async () => {
  log("test a");
});
```

The top frame is `WTF::removeIterator`, the check of hash table iterators that only a debug build
has, under `JSC::AOT::Typed::LinkFlow::siteOf` or `findWhatSomeLaneWasGiven`, on a "Bun Compile"
thread inside `runOnLanes`. So two lanes of the linker use one `HashMap`, one of them changing
it. It is what makes `test-aot.test.ts`, `bundler_compile_aot.test.ts` and the `--aot` case of
`global-setup.test.ts` fail on a debug build. CI has no debug lane. The hand-off for it was not
taken up.

Files: `src/runtime/shell/builtin/cut.rs` (new), `src/runtime/shell/Builtin.rs`,
`src/runtime/shell/IOReader.rs`, `src/runtime/shell/mod.rs`, `docs/runtime/shell.mdx`,
`test/js/bun/shell/commands/cut.test.ts` (new).

### 2026-11-16: `maxArrayLength` and `maxStringLength` for `Bun.inspect()` and `console.dir()`

`console.log` prints the first 100 elements of an array and then `... 900 more items`, and nothing
could change the 100. `Bun.inspect(list, { depth: Infinity })` stops there too, which is
oven-sh/bun#15193 (open since November 2024; the answer in it is that `util.inspect` has
`maxArrayLength` and `Bun.inspect` does not, and that the issue stays open to track it). The two
options that `util.inspect()` has for this now work in Bun's native formatter, under Node's names
and with Node's rules.

```ts
const list = Array.from({ length: 500 }, (_, i) => i);

Bun.inspect(list, { maxArrayLength: 3, compact: true }); // "[ 0, 1, 2, ... 497 more items ]"
Bun.inspect(list, { maxArrayLength: null }); // all 500 elements
console.dir(list, { maxArrayLength: Infinity }); // prints all 500 elements

Bun.inspect({ body: "hello world" }, { maxStringLength: 5, compact: true });
// '{ body: "hello"... 6 more characters }'
```

- `maxArrayLength` counts the elements of an array, a typed array, an `ArrayBuffer`, a `Set` and a
  `Map`, at every depth. `null` and `Infinity` are no limit. `0` and a negative number print no
  element (`[ ... 3 more items ]`). A number is rounded down, `NaN` is 0, and a value of another
  type is not an option, as for `depth`. Nothing throws.
- `maxStringLength` counts the UTF-16 code units of a string that is printed in quotes: the value
  itself, an element, a property, a key of a `Map`. A surrogate pair is printed whole or left out
  whole. Property names, regular expressions and the strings that `console.log` prints without
  quotes are not cut.
- What is left out is counted and printed dim: `... 12 more items`, `... 1 more character`.
- Without the options one letter changes: an array of 101 elements ended with `... 1 more items`
  and now ends with `... 1 more item`, as in Node. Everything else is as before. An array stops at
  100 elements, a typed array at 513 with its `... 487 more`, and a `Set`, a `Map` and a string
  are printed whole. Node's own defaults (100 for all four kinds, 10,000 characters) are not
  taken over, because that would change what `console.log` prints today.

oven-sh/bun#31809 is an open pull request of June 2026 for the array half of this (for
oven-sh/bun#31808, "console.dir regression"): arrays only, no typed arrays, sets, maps or strings.
It was found after this commit was written. The rules for the number were then made the same as
there and in Node (rounded down, never an error), so if it lands, the array part of this commit
goes and the rest stays.

How it is built. `FormatOptions` and `Formatter` in `src/jsc/ConsoleObject.rs` have
`max_array_length` and `max_string_length`, both `Option<u32>`, where `None` is what each kind did
before. `Bun.inspect` reads them through its bindgen dictionary (a union of `undefined`, `null`, a
number and anything else), and `console.dir` reads them beside `depth` and `colors`. The array
printer had the 100 as a literal. A `Set` and a `Map` are walked by a C callback that cannot stop,
so its context counts what it skips. The typed array printer has a loop for an explicit limit and
keeps its own for the default. The head of a UTF-16 string goes through the printer that a whole
one goes through, so what is escaped does not depend on the limit.

Tests. 13 new cases in `test/js/bun/util/inspect.test.js`: arrays, nested arrays, an array with
holes, typed arrays under and over their default of 513, sets and maps on one line and on several,
the colors of what is left out, the numbers that are rounded, strings in Latin-1 and UTF-16 with
a surrogate pair at the cut, and `console.dir` in a child process. 12 of them fail on bun 1.4.3.
The thirteenth is a guard that passes on both: property names and regular expressions stay
whole. The case that expected `... 1 more items` expects `... 1 more item`. All 152 cases of the
file pass on the debug build, and so do `console-log.test.ts`, `inspect-error.test.js` and
`test/js/node/util/util.test.js`. `test/integration/bun-types` passes with the new lines in its
fixture.

Not done, and known.

- `console.log` takes no options, so `console.log(list)` still stops at 100. The way around is
  `console.dir(list, { maxArrayLength: null })`. A default for the process is what
  oven-sh/bun#12762 asks for. `--console-depth` and `console.depth` in bunfig.toml are the
  precedent, and it is a decision of its own.
- A function behind `[Bun.inspect.custom]` gets `depth` and `colors` in its options, as before.
  The two limits are not passed on to it, so an `inspect(this.items, options)` in it uses
  `util.inspect`'s defaults.
- The entries of a `Map` iterator and of a `Set` iterator are not limited. A `Buffer` has its own
  printer (`<Buffer 61 62 ...>`). `Bun.inspect.table` reads neither option. `showHidden` is not
  here.
- A limit of 0 prints an array on one line whatever `sorted` says.
- The size of the release binary was not measured, and only Linux x64 ran. The code has no line
  that depends on the platform.

Found on the way, in upstream and not changed here: `Bun.inspect(new BigInt64Array(600))` ends
with `0nn, ... 87 more ]`. The typed array printer writes the `n` of a BigInt a second time in
front of its `... N more` (`write_typed_array_elements`). It was handed off to upstream's queue.
The loop for an explicit limit does not do it.

Rebase notes. 77 patches onto oven-sh/bun 5f3f8fe483e, 35 commits after the base of 2026-11-15
(ed436333444). The 35 are the next round of "who owns what": a `BufferedReader` returns its
result instead of calling its parent, the hot reloader is a value that the watcher owns, a
`Bun.build` is a task that the bundle thread owns and a plugin request is a `Box`, a dependency
version is an enum, picohttp is gone, a cast to a class returns a guard, the test runner's steps
are sequence entries, and the VM is built with a struct literal where it was zeroed memory. 29 of
the 77 patches stopped the rebase. 28 were ported by hand and one is dropped (below). The build
then found errors in 20 patches, each fixed in its patch.

- Dropped: `build.resolve()` (2026-11-07). See [Dropped](#dropped).
- Where a port is more than a port, for a reader who takes one of these patches:
  - `wc` (2026-08-15): the read of a file that cannot be polled is `read_chunks` of the new
    reader with no event, and `on_io` and that read share one function. The reader is started
    once, by `get_fd() != fd`.
  - `.env` restart and `--watch-path`: the reloader has its flags as fields. `--watch-exclude` is
    an `ExcludePatterns` value (new, in `src/watcher/exclude.rs`), which
    `Watcher::set_exclude_patterns` takes once before the thread starts. The entry point is
    tested against it before the reloader is boxed, and `Watcher::is_watching_file` replaces the
    method of `ImportWatcher`, which no longer exists.
  - `#semver:` (2026-09-17): upstream took `url` out of the commit request, so the request has
    `source: GitCommitSource::{Clone(id), Remote(url)}` where it had an optional clone id.
  - S3 metadata (2026-09-27): the metadata headers are part of what `SignResult::headers()`
    returns, where two callers appended them. `SignResult::MAX_HEADERS` is a constant again (11),
    and the array of signed headers is typed with it. `stat()` reads the response's `Headers`.
  - `Bun.build({ watch })` (2026-10-09): the array for the inputs is a field of
    `BuildOwner::Promise`, which stays on the JS thread, and the task has the paths.
  - `alias` (2026-10-21): upstream now sends every import that a plugin declined back through
    `resolve_import_records`, which is what this patch did for the imports with an alias. Its own
    `resolve_records` and `after_plugins` are gone, the step reads `PluginAnswer`, and a module
    that a plugin named has no alias. The commit message and the entry say so.
  - `globalSetup` (2026-10-31): `before_process_exit` runs on both ways out of `global_exit`, and
    `Teardown::MainThreadStop` returns `false` ("do not drop the VM").
  - `import.meta.hot` (2026-11-05): the transpiler cache is version 53. Upstream took 52.
  - zip (2026-11-06): a `Blob` from a JS value is a guard, so the bytes of a zip entry are read
    in the loop that holds it, as upstream does for tar.
  - Web Locks (2026-09-21): one `EventLoopKeepAlive` that is active while a request of the
    client waits, where it called `refEventLoop()` once for each.
  - `bundler_npm.test.ts`: upstream and the `bytes` loader patch both moved the same three
    numbers. They are the sum of both moves now, and the test passes with them.
- `cargo fmt --all --check` passes. The source lints pass (203) on the release binary. On the
  debug build two of them scan the source tree for longer than their five seconds.
- Windows and macOS. `cargo check --workspace` passes for each of the 12 targets of CI, which is
  what `bun run rust:check-all` runs (Linux with glibc and musl, macOS, Windows, Android and
  FreeBSD). So the Windows and macOS lines of the ported patches compile, among them the append
  copy of `copy_file.rs`, `win_watcher.rs` and the two readers of the shell. They did not run.
- What ran afterwards. The debug build links. The 115 test files that the stack adds or changes
  ran on it, and about 13,500 cases pass. What fails is of this machine or of a debug build: ten
  PostgreSQL and three MySQL cases (its databases), `should be the node version on the host`,
  one `--aot` case (see 2026-11-15), and two to six `glob.scan` cases at their 30 seconds in a
  tree of 315,000 files. Five more failed while five test files ran at once and pass when their
  file runs alone: `--parallel: each worker has a unique JEST_WORKER_ID`, two cases of
  `module-graph-isolation.test.ts` at their 5 seconds, `Bun.file(0) survives GC`, and
  `memleak_pipeline` of `shell/leak.test.ts` at its 100. `semver.test.ts` and
  `caseChange.test.ts` needed a `bun install` in `test/` first. The fork's three workflows were
  green for the push of 2026-11-15.
- Only the tip of the stack was built, as before.

Files: `src/jsc/ConsoleObject.rs`, `src/runtime/api/BunObject.rs`,
`src/runtime/api/BunObject.bind.ts`, `packages/bun-types/bun.d.ts`, `docs/runtime/utils.mdx`,
`test/js/bun/util/inspect.test.js`, `test/integration/bun-types/fixture/index.ts`.

### 2026-11-17: `bun` runs a script that is piped to it

`echo 'console.log(1)' | bun` printed the help. A script on stdin ran only behind `bun -` or
`bun run -`. `node`, `python`, `ruby` and `sh` read their script from stdin when no file is named,
so shell scripts are written that way: a here-document, `curl ... | node`, `node < file`. Under
the `node` that `bun --bun` and `bunx` put in `PATH` those failed with
`error: Missing script to execute`. Now, when no script is named and stdin is not a terminal,
`bun` runs what stdin holds.

```sh
echo 'console.log("hello")' | bun
bun < script.ts
bun --smol <<'EOF'
const answer: number = await Promise.resolve(42);
console.log(answer);
EOF
```

- The script is the entry point `[stdin]` of the working directory, the one `bun run -` makes:
  TypeScript with JSX, top-level await, `require` and `import`, and `import.meta.path` ends in
  `[stdin]`.
- `process.argv` is the executable alone, as in Node. `bun run -` still has its `-` in
  `process.argv[1]`.
- The flags in front of it apply: `--preload`, `--smol`, `--define` and the rest.
- Only a `bun` without a command does this. `bun run` without a script prints the scripts of the
  package.json and its help, as before.
- Only a command line on which nothing went unused does this. `bun -e ""`, `bun -p ""` and a
  flag that is not known (`bun --tpyo`) do not read stdin. They get the help as before, and
  under the name `node` the error as before.
- An empty stdin keeps the help. `bun < /dev/null`, a stdin that is closed and a child whose stdin
  is ignored (the default of `Bun.spawn`) print what they printed before. Node runs the empty
  script there and exits with 0. The help is more use than nothing, and it is what a `bun` in a
  CI step or a Dockerfile gets today. Empty is no byte at all: `echo | bun` runs a newline.
- A stdin that cannot be read, `bun < some-directory`, is an error with exit code 1.
- Under the name `node` Bun does what Node does, for an empty stdin too: nothing runs and the
  exit code is 0. A terminal still gets the REPL. `node - a b` reads the script from stdin and
  passes `a b` to it. Before, it looked for a file with the name `-`.
- `bun -` and `bun run -` with an empty stdin run nothing and exit with 0, like `node -`. They
  failed with `error: Module not found` for `[stdin]`.

One thing changes for a program that is not a script: a `bun` without arguments whose stdin is a
pipe that nobody writes to and nobody closes now waits for that pipe, where it printed the help.
That is what `node` and `python` do with such a pipe. On Windows the terminal of Git Bash, Cygwin
and MSYS2 is such a pipe, and it is told apart (`std::io::IsTerminal` knows its name), so `bun`
typed there prints the help.

How it is built. The argument parser sets `runtime_options.may_read_script_from_stdin` when the
command line has no `-e` or `-p` and no flag that it did not know. `RunCommand::exec_stdin` is
split into `read_stdin` and `boot_stdin`, with three callers: `exec_stdin` for `-`, which puts
the `-` into the arguments, the new `exec_piped_stdin`, which returns `false` for a command line
that does not ask for it, a terminal and an empty stdin, and `exec_as_if_node`, where it printed
`Missing script to execute` and where a positional `-` now is stdin. `exec_auto_or_run` in
`src/runtime/cli/mod.rs` calls `exec_piped_stdin` where a `bun` without a command went to the
help. An empty script gets a newline in `boot_stdin`, because an empty `eval.script` means that
there is none.

Tests, in `test/cli/run/run-eval.test.ts`, 25 new cases. The seven that `bun run -` has also run
for `echo | bun`, with `process.argv` as the executable alone. Sixteen for the rules above:
TypeScript with top-level await, a pipe, a file as stdin, a `--preload` in front, the exit code,
an uncaught error that names `[stdin]`, a stdin that holds nothing (ignored, an empty file, a
pipe that is closed at once), `bun run`, `-e` that keeps stdin for its code, `-e ""` and an
unknown flag that do not run stdin, a directory as stdin, and four with `argv0: "node"`. Two for
`bun -` and `bun run -` with an empty stdin. 19 of the 25 fail on bun 1.4.3. The six that pass
on both pin what does not change. All 82 cases of the file pass on the debug build.
`test/js/bun/shell/exec.test.ts` has a case that runs a `bun` without arguments for its help. It
gets an empty stdin now, where it had the stdin of the test run.

Not done, and known.

- Windows did not run. The reading is the code of `bun run -`, which has its Windows test, and
  `cargo check` passes for `x86_64-pc-windows-msvc`. The check for the terminal of Git Bash is
  the standard library's and was not tried there.
- `--watch` and `--hot` keep the process alive after the script, as they do for `bun run -`, and
  a restart has no stdin left to read. `--aot` answers
  `no file matches the entry point "[stdin]"`, as it does for `bun --aot -`.
- A read that fails with `EAGAIN`, on a stdin that another process made non-blocking, is the
  error above and is not tried again.
- Found on the way, in upstream and in bun 1.4.3, and not changed here:
  - `echo ... | bun - a b` does not pass `a b` to the script. The `-` is skipped like a flag,
    `a` is read as the command (`bun add`), and the packages `a` and `b` are installed.
    `bun - left-pad` and `bun run - a b` are right.
  - Under the name `node`, `node --version` fails with `Missing script to execute` and
    `node -v` with `Invalid Argument '-v'`. `--version` is a flag of `bun` alone, so the table
    of `node` does not know it. A script of package.json that asks `node --version` fails under
    `bun --bun run`.

Rebase notes. 77 patches onto oven-sh/bun 67d1f55fb37, 41 commits after the base of 2026-11-16
(5f3f8fe483e). The 41 are the round of "no JS types in the core": the shell builtins share one
write path and one state enum (oven-sh/bun#49161), the redis client is a core with events
(oven-sh/bun#49153 and three after it), the postgres and mysql requests are a pipeline of enums
(oven-sh/bun#49172, oven-sh/bun#49155), an S3 upload is a state machine behind one `NetworkSink`
(oven-sh/bun#49165), libdeflate, llhttp, ls-hpack and libwebp are Rust crates now, a request of
the HTTP client has one owner, `bun test --parallel` has a schedule crate, and a bit set is
borrowed. 32 of the 77 patches stopped the rebase. All were ported and nothing is dropped. The
build, and a search for what upstream removed, then found errors in four more (`--dry-run`,
`--filter '[rev]'`, the coverage ignore hints and the compression of `Bun.serve`), each fixed in
its patch.

- Where a port is more than a port, for a reader who takes one of these patches:
  - The shell builtins (`wc`, `head` and `tail`, `sort` and `uniq`, `cut`, `wait`, `break` and
    `continue`, and the changes to `export`, `yes`, `rm`, `mkdir`, `touch`, `cp`): written again
    for `Builtin::sink`, `finish` and `fail`. The ones that read input keep what they have
    between events in new variants of upstream's `State` (`Wc`, `HeadTail`, `SortUniq`, `Cut`,
    `Wait { parked_on }`), and `Builtin::on_io_writer_chunk` calls their `on_write`. `cut` is
    asked first and gets the error itself, because it tells a closed pipe from the failures it
    reports. `sort` keeps its own last write, because a failed one exits with 2. The usage
    strings that the old registry held and nothing printed are gone.
  - `redis.multi()` (2026-10-20): the queue of a transaction and the reading of its replies are
    in the core (`src/valkey/client.rs`: `send_transaction`, `Plan`, `on_transaction_reply`, the
    events `Executed` and `Invalid`), with nine tests in `src/valkey/tests/client.rs`. The JS
    layer builds the array or the error. A transaction reaches its client through the internal
    field only.
  - Cursors (2026-10-26): the states of a cursor are in `src/sql/postgres/pipeline.rs`
    (`Protocol::{Cursor, Fetch, Close}`, `Stage::Suspended`, `refuses` for the transaction
    rule), its messages in `frontend.rs`, with four tests in `src/sql/tests/postgres.rs`.
    `protocol/Close.rs` is gone.
  - S3 metadata (2026-09-27) and copy (2026-10-25): the metadata is a field of upstream's
    `Target` and is set in `NetworkSink::send` for the requests that create the object. The copy
    is a `Callback::Copy` of the new `simple_request.rs`.
  - SOCKS5 (2026-09-13): `write_socks_handshake` and `on_socks_data` return
    `ControlFlow<NextStep>`, as `on_writable` and `on_data` do now.
  - zip (2026-11-06) and the compression of `Bun.serve` (2026-09-04): `bun_deflate`
    (`Compressor`, `Level`, `compress_to_vec`) where libdeflate was. A compressor that cannot be
    allocated is an out-of-memory error, where it was `DeflateInitFailed`.
  - `import.meta.hot` (2026-11-05): `ImportMetaHotUse` is beside upstream's `ParsedForCache` in
    `src/js_parser/parse/parse_entry.rs`. The cache is still version 53, upstream 52.
  - `globalSetup` (2026-10-31): `Argv::joined()`. The host of the setup gets `--name=value`, and
    a worker keeps upstream's `--name value`, which upstream's new test of the worker's
    arguments pins.
  - `--last-failed` and `collectCoverageFrom`: upstream has one `count_unfinished` for a file
    that was interrupted, aborted or lost to a crash. The record of a failed file and
    `worker_crashed` are set in the arm of the crash, where they were.
  - `--filter '[rev]'`: `DynamicBitSet::copy_from`, and on Windows one
    `EventLoopHandle::leak_mini()` for the thread where it made an `AnyEventLoop`.
  - `collectCoverageFrom`: `SavedSourceMap` is no `OnSourceMapChunk` any more, so
    `CoverageInclude.rs` has a handler of three lines that files the map.
  - The file lists of the entries of `redis.multi()`, cursors and `import.meta.hot` name the
    files as they are now.
- `cargo fmt --all --check` passes. The source lints pass (203) on the release binary. On the
  debug build three of them run into their five seconds. The bun-types test passes (30).
  `cargo test` passes for `bun_valkey`, `bun_sql`, `bun_sql_jsc` and `bun_shell_parser`.
- Windows and macOS. `cargo check --workspace` passes for `x86_64-pc-windows-msvc` and
  `aarch64-apple-darwin`. The other ten targets of `bun run rust:check-all` were not checked
  today. The Windows check found the `AnyEventLoop` line above. Nothing ran on either.
- What ran afterwards. The debug build links. The 116 test files that the stack adds or changes
  ran on it, and about 13,800 cases pass. What fails is of this machine or of a debug build: ten
  PostgreSQL and three MySQL cases (its databases), `should be the node version on the host`,
  one `--aot` case (see 2026-11-15), two `glob.scan` cases at their 30 seconds, and the seven
  snapshots of `visible-surface` and `members-of-prototype-objects`, which a debug build cannot
  match (`AsyncLocalStorage` has an `__id__` there, and `emit` reads `this` for its log). One
  case of `process.test.js` failed while 33 test files ran in one process and passes when its
  file runs alone. The server cases of `valkey.test.ts` need the `redis_unified` container, so
  its eight transaction cases ran against the local Redis from a copy of the block, and pass.
  `caseChange.test.ts` needed a `bun install` in `test/` first. The fork's three workflows were
  green for the push of 2026-11-16.
- Only the tip of the stack was built, as before.

Files: `src/runtime/cli/run_command.rs` (`exec_piped_stdin`, `stdin_is_terminal`, `read_stdin`,
`read_piped_stdin`, `boot_stdin`, `exec_as_if_node`), `src/runtime/cli/mod.rs`,
`src/runtime/cli/Arguments.rs`, `src/options_types/context.rs`
(`may_read_script_from_stdin`), `docs/runtime/index.mdx`, `test/cli/run/run-eval.test.ts`,
`test/js/bun/shell/exec.test.ts`.

### 2026-11-18: BLAKE3 in `Bun.CryptoHasher`

`new Bun.CryptoHasher("blake3")` threw `Unsupported algorithm blake3`. oven-sh/bun#24111 asks for
it (open since October 2025, 20 thumbs up). BLAKE3 is what content-addressed stores, build caches
and file synchronisers hash with, because a long input is hashed several kilobytes at a time, and
in Bun that meant a package in JavaScript or WebAssembly, or a native addon. It is now an
algorithm of `Bun.CryptoHasher`, from a new crate in safe Rust and one Highway kernel.

```ts
const hasher = new Bun.CryptoHasher("blake3");
hasher.update("hello ");
hasher.update("world");
hasher.digest("hex"); // "d74981efa70a0c880b8d8c1985d075dbcbf679b99a5f9914e5aaf96b831a9e24"

Bun.CryptoHasher.hash("blake3", await Bun.file("disk.img").bytes()); // a Buffer of 32 bytes

// BLAKE3 has as much output as is asked for. A TypedArray gets as much as it holds.
const sixtyFour = new Bun.CryptoHasher("blake3")
  .update("hello world")
  .digest(new Uint8Array(64));
```

- The name is `blake3`, in any case of its letters. `.algorithm` is `"blake3"`, `.byteLength` is
  32, and `Bun.CryptoHasher.algorithms` and the type `Bun.SupportedCryptoAlgorithms` have it.
  `blake3-256` is not a name: a name that is accepted cannot be taken back later.
- `digest()`, `digest(encoding)` and the static `hash()` give the 32 bytes of the hash.
  `digest(typedArray)` fills the whole array, as it does for `shake128` and `shake256`, and the
  first 32 bytes are the hash. An array of less than 32 bytes throws. The static
  `hash(name, input, typedArray)` writes 32 bytes and no more, as it writes 16 for `shake128`.
- `update()`, `copy()` and the empty hasher after `digest()` are those of every algorithm.
- It takes no key. `new Bun.CryptoHasher("blake3", key)` throws
  `HMAC is not supported for this algorithm yet`, as for `blake2s256` and the SHAKEs. That
  argument means HMAC. BLAKE3 has a keyed mode of its own, which is not HMAC, and an argument
  that means one thing for 16 algorithms and another for the 17th is a trap. The keyed mode and
  the key derivation mode are not exposed.
- `node:crypto` does not have it, because Node does not. `createHash("blake3")` throws
  `Digest method not supported`, `crypto.hash("blake3", data)` throws
  `Digest method blake3 is not supported`, `createHmac` throws `ERR_CRYPTO_INVALID_DIGEST` and
  `getHashes()` does not list it. node:crypto gets the digests that BoringSSL has no streaming
  context for from the hashers of `Bun.CryptoHasher`, and it got every one of them. That bridge
  is a list now (the four SHA-3, the two SHAKEs, `blake2s256`, and the four it had by name), so
  an algorithm that is added to `Bun.CryptoHasher` is not added to node:crypto by accident. The
  one form of `crypto.hash()` that Node does not have, with a TypedArray for the result, is
  `Bun.CryptoHasher.hash()` and takes `blake3`.
- `Bun.CSRF` does not take it. Its list of algorithms is its own.

Numbers. The release build for linux x64 at `-march=nehalem`, on an AMD EPYC with AVX-512.
`Bun.CryptoHasher.hash(name, input, typedArray)`, the median of 10 interleaved rounds, in MiB/s.
Two rows of the same algorithm differ by 0.2% at most up to 1 MiB, and by 1.7% at 16 MiB.

| MiB/s                  | 32 B | 1 KiB | 2 KiB | 4 KiB | 16 KiB | 64 KiB | 1 MiB | 16 MiB |
| ---------------------- | ---- | ----- | ----- | ----- | ------ | ------ | ----- | ------ |
| `blake3`               | 174  | 954   | 1243  | 2331  | 7965   | 9453   | 9912  | 9658   |
| the AVX2 kernel alone  |      |       | 919   | 1726  | 3482   | 3700   | 3751  | 3671   |
| the SSSE3 kernel alone |      |       | 992   | 1874  | 2024   | 2072   | 2077  | 1955   |
| in updates of 1 KiB    |      |       | 891   | 925   | 953    | 967    | 966   | 964    |
| `sha256`               | 277  | 1707  | 1878  | 1986  | 2076   | 2098   | 2102  | 2096   |
| `sha1`                 | 296  | 1803  | 1988  | 2101  | 2192   | 2212   | 2220  | 2221   |
| `blake2b512`           | 164  | 1027  | 1066  | 1089  | 1108   | 1113   | 1114  | 1116   |
| `sha512`               | 137  | 741   | 814   | 849   | 884    | 891    | 895   | 895    |

The second and third rows are builds with the wider targets compiled out, 6 rounds each. An
update of less than two kilobytes never reaches the kernel, so the fourth row is the code for
one block at a time, with a call from JavaScript for each kilobyte. An input that comes in such
updates is hashed at that speed, however long it is, and the docs say so. Up to one kilobyte
BLAKE3 is that code alone, and this CPU hashes SHA-256 and SHA-1 with instructions of their own:
175 ns against 110 ns for 32 bytes, and 0.56 of the speed of `sha256` at 1 KiB. From 4 KiB with
AVX-512, and from 16 KiB with AVX2, it is the fastest row of the table.

What it costs a program that never names it, measured on the same two release builds:

- 28,672 bytes of executable (156,096,704 to 156,125,376, stripped). 12,774 of them are the
  kernel (6,962 for AVX-512, 3,037 for AVX2, 2,775 for SSSE3), 8,688 the crate, 434 the dispatch.
- No static initializer, and no instruction of it at startup or in a call for `sha256`,
  `shake256`, `blake2s256` or a digest of node:crypto (`qemu-x86_64 -d in_asm` over its symbols
  shows no block. One `blake3` call shows 76).
- The lookup of a name, in instructions of `lookup_ignore_case` for one call, counted with
  `qemu-x86_64 -one-insn-per-tb`: `sha256` 89 to 89, `sha512` 89 to 89, `sha1` 60 to 60, `md5`
  55 to 55, `blake2b512` 124 to 124, `shake256` 206 to 206. Two names change, `sha384` from 86
  to 92 and `sha224` from 92 to 89, because `blake3` is the seventh name of six letters and
  the comparisons of that length have a new order.
- Cells of the garbage collector for one call, from `heapStats()`: the constructor 1 to 1,
  `update()`, `digest(typedArray)` and the static `hash()` 0 to 0. One read of
  `Bun.CryptoHasher.algorithms` makes 20 strings where it made 19.
- A `blake3` hasher is 136 bytes beside its cell. 200,000 of them alive, each after one update
  and one digest, peak at 91 to 94 MB of resident memory. The same loop is 82 to 84 MB for
  `blake2s256` and 122 to 125 MB for `sha256`, before this commit and after it.

How it is built.

- `src/blake3` is the crate `bun_blake3`, `#![forbid(unsafe_code)]`, derived from the reference
  implementation of the BLAKE3 team (CC0, listed in `LICENSE.md`), the hash mode alone. It has
  the compression function for one block, the state of one chunk, and the tree.
- The tree is driven the way the `blake3` crate drives it and not the way the reference does.
  The reference hashes a chunk, then merges. Here, while more than one kilobyte is left, the
  longest run of whole chunks that is a power of two, that begins where a subtree of its length
  begins, and that is 256 at most goes to the kernel in one call. The kernel gives the chaining
  value of each chunk, then each level of parents is one more call, down to two values. Those
  two go on the stack unmerged, because their parent is the root if no more input comes, and
  the root is compressed another way. The last kilobyte of an input is never hashed ahead, for
  the same reason.
- A run is two chunks or more. On this CPU two chunks in the kernel are 1.3 times the scalar
  code with AVX-512 and 1.0 to 1.05 times with SSSE3. With AVX2 they are 0.93 to 0.98 times,
  so up to 7% slower than without the kernel, and four chunks are 1.8 times. The lower numbers
  are from the review of the commit, with the constructor, `update()` and `digest()`.
- The stack of chaining values is a `Vec` that is empty until the second kilobyte. Inline it
  is 1,728 bytes for an input of 2^64 bytes, and most hashers see one kilobyte or less. A
  `const` assertion holds the hasher at 136 bytes.
- `src/jsc/bindings/highway_blake3.cpp` is the kernel: `Blake3HashMany` compresses several
  inputs at a time, one in each 32-bit lane, for chunks (16 blocks each) and for parents (one
  block each). The words of the inputs are transposed into the lanes with interleaves, and the
  chaining values are written as the bytes that the next level reads. It is compiled for the
  baseline (SSSE3 on x64, NEON on arm64), for AVX2 and for AVX-512, and `BUN_HWY_DISPATCH` picks
  one at the first call. The AVX-512 target has groups of 16 and of 8, the others one width. A
  group that is not full hashes its last input again in the lanes that are left, so the kernel
  hashes every input it is given and returns nothing. A kernel that did less would give a wrong
  hash, and no caller has a scalar loop that could hide that.
- The seven rounds are a loop. Unrolled, with the schedule as constants, the three targets were
  32,690 bytes where they are 12,774, and 1% to 4% faster with AVX-512. With a group of four
  lanes beside each wider one they were 46,275 bytes and no faster.
- `bun_highway::blake3::hash_many` is the safe wrapper, and the one `unsafe` block of what
  ships. The stand-in for the kernel in the tests of the crate has another. The wrapper panics
  unless the input is exactly as many inputs as the output has room for.
- The algorithm is one more variant of `bun_sha_hmac::evp::Algorithm` and one more row of
  `for_each_zig_algo!` in `src/runtime/crypto/CryptoHasher.rs`, which is how `blake2s256` and
  the SHAKEs are there. The enum is not `#[non_exhaustive]` any more, and `tag_cstr` has no
  `_ => unreachable!` arm, so a variant without a name is an error of the compiler and not a
  panic in `.algorithm`.

Why not the `blake3` crate of crates.io, which is one dependency and one row. The registry crates
of `Cargo.lock` went from 186 at the port to Rust to 182, and the six that came are for tests and
for one build script, so it would be the first one added to what ships. Built without a C
compiler it has kernels written with `core::arch` and a CPU detection of its own, which is what
`clippy.toml` and the source lint `byte-search.test.ts` keep out of the tree, and it has none for
NEON or AVX-512.
Built with one, its build script needs a C compiler for each of the twelve targets. And why not
the crate of this commit without a kernel: it is the row of updates of 1 KiB above, 0.46 of the
speed of `sha256` on this CPU, for an issue whose reason is speed.

Tests.

- `cargo test -p bun_blake3` (8 tests, and the crate is in `scripts/rust-test.ts`). The 35
  official test vectors at 131 bytes of output, and their prefixes. The file is
  `test/js/bun/util/blake3-test-vectors.json`, as it is in the BLAKE3 repository. A second
  BLAKE3 in `tests/support.rs`, written the plain way of the paper, passes the same vectors and
  then says what to expect at 125 more lengths, for two updates split at each place near a
  block and a chunk, for updates of 17 sizes, and for 300 inputs in updates of changing sizes.
  That BLAKE3 also stands in for the kernel, as `src/deflate/tests/support.rs` does for its
  kernels, and records each call. One test has the list of calls for 1, 2, 3, 4, 8, 16, 17, 100
  and 600 kilobytes, and one for a run that cannot begin where the input does.
- `test/js/bun/util/bun-cryptohasher.test.ts`, 10 new cases, through the real kernel. The
  official vectors by the constructor, by the static `hash()` and into an array of 131 bytes.
  Each vector in two updates, split near every kilobyte. 48 lengths up to 777 kilobytes in one
  update, in updates of one kilobyte, which the kernel never sees, and in uneven updates: the
  three agree. The empty hasher after `digest()`, `copy()`, the name in capitals, four names
  that are refused, the key that is refused, and the three forms of the static `hash()`. The
  tables of the file that list every algorithm have `blake3`, and one case holds the message
  for a name that is not known to the list of algorithms. Without the commit 9 of the 10 fail
  and the other 145 cases of the file pass.
- `test/js/node/crypto/crypto.test.ts` has the list of algorithms, the digest of `hello world`,
  and one case for what node:crypto answers. `crypto-hmac-algorithm.test.ts` and
  `csrf.test.ts` have the name where they list what is refused.
- `test/js/bun/jsc-stress/fixtures/simd-baseline.test.ts`, which CI runs under an emulated
  baseline CPU, hashes the official vectors of two kilobytes and more.
- The three x64 targets ran here. AVX-512 on the host. AVX2 under `qemu-x86_64 -cpu Haswell` and
  SSSE3 under `-cpu Nehalem`: the 9 cases and the `simd-baseline` case pass on the debug build,
  and a line printed from the kernel named the target each time (the line is not in the
  commit). `scripts/verify-baseline-static` passes on the release build with two new lines in
  `allowlist-x64.txt`, for the AVX2 and AVX-512 kernels.

Not done, and known.

- The NEON target did not run, and no arm64 or Windows build was made: there is no such machine
  here, and the fork's CI builds nothing. The kernel is one template for every width, so NEON
  takes the path that SSSE3 takes, with other instructions under it. The two lines in
  `allowlist-x64-windows.txt` are the Linux lines in the spelling of that file, and were not
  made by a Windows build.
- oven-sh/bun#49021, open, replaces Highway with `bun_simd`, SIMD in safe Rust. If it lands,
  `highway_blake3.cpp` and the body of `bun_highway::blake3::hash_many` are written again on
  it, about 250 lines. The crate, the name, the tests and the docs stay.
- Up to one kilobyte the code is scalar, and slower than `sha256` where the CPU has SHA
  instructions. The `blake3` crate compresses a single block with vectors too. That is a second
  kernel, and it is not here.
- No keyed mode, no key derivation mode and no option for the length of the output. Each needs
  an argument that `Bun.CryptoHasher` does not have yet, and must not be the HMAC key.
- The static `hash(name, input, typedArray)` writes `byteLength` bytes for the SHAKEs and for
  `blake3`, and `digest(typedArray)` fills the array. That difference is older than this
  commit.
- `bun_sha_hmac::hmac::generate` still panics for a variant that BoringSSL has no `EVP_MD` for.
  `Bun.CSRF`, its one caller with a name from JavaScript, keeps such names away with its list.
- `new Bun.CryptoHasher(name, key)` with a name that is not known answers with the list of all
  algorithms, and four of the twenty take no key: `blake2s256`, the two SHAKEs, and now
  `blake3`. A review of the diff before the push asked for `blake3` to be left out of that
  message. It is kept, so that the message and `Bun.CryptoHasher.algorithms` stay one list,
  and a test holds them together. The other seven points of that review are changed in the
  commit: the docs and the test for the one form of `crypto.hash()` that takes `blake3`, the
  docs for updates of less than two kilobytes, the comment and the numbers for a short run
  with AVX2, and four of wording and types.
- oven-sh/bun#27028 (zacoons, February 2026) was the first patch for the issue: one line that
  put Zig's `std.crypto.hash.Blake3` into the same table under the name `blake3-256`. It was
  closed after the rewrite in Rust took the file and the implementation away. This commit has
  its place in the table, and its edits to the lists of the tests.

Rebase notes. 78 patches onto oven-sh/bun 4ce14ba8b15, 5 commits after the base of 2026-11-17
(67d1f55fb37).

- `redis.multi()` (2026-10-20) stopped the rebase in three files. oven-sh/bun#49200 gives
  `connect()` and `onclose` the reason of a failure and added `Reason` and a helper `refused`
  where the patch added `Transaction` and a helper `invalid`. Both are kept. The tests of the
  crate pass (`cargo test -p bun_valkey`, 43), and so do `connection-failures.test.ts` (112),
  `valkey-gc.test.ts` (29), the 19 cases of `valkey.test.ts` that need no server, and its 8
  transaction cases against the local Redis from a copy of the block.
- The compression of `Bun.serve` (2026-09-04) did not stop the rebase and did not build.
  oven-sh/bun#49035 replaces the brotli library with an encoder in safe Rust, and
  `bun_brotli::encode_append` is gone. `Compression.rs` uses `Encoder::with_quality` and
  `max_compressed_size` now, in its patch. `bun-serve-compress.test.ts` passes (22).
- oven-sh/bun#49154 gives the DOM wrappers one base class. The wrappers that the stack adds
  built as they were, and their tests pass: EventSource (18), FileReader (44), Web Storage (36),
  Web Locks (36).
- `cargo clippy --workspace`, which upstream's CI runs and the fork's does not, refused one
  statement in each of two patches: `jsr:` (2026-10-18, `field_reassign_with_default` in
  `src/resolver/package_json.rs`) and cursors (2026-10-26, `needless_pass_by_value` for `park`
  in `src/sql_jsc/postgres/Cursor.rs`). Each is changed in its patch, and clippy passes for the
  workspace.
- `cargo fmt --all --check` passes. The source lints pass (206) on the release build. The
  bun-types test passes (30) with `AOT_ENGINE_DIRECTORY` set to the `aot` folder of the
  prebuilt WebKit, which one of its cases needs on a machine without `vendor/WebKit`. Also run
  on the debug build after the rebase: `module-graph-isolation.test.ts` (417) and
  `proxy.test.ts` (148). The fork's three workflows were green for the push of 2026-11-17.
- Only the tip of the stack was built, as before.

Files: `src/blake3/` (`lib.rs`, `Cargo.toml`, `tests/main.rs`, `tests/support.rs`),
`src/jsc/bindings/highway_blake3.cpp`, `src/highway/blake3.rs`, `src/highway/lib.rs`,
`src/sha_hmac/sha.rs`, `src/runtime/crypto/EVP.rs`, `src/runtime/crypto/CryptoHasher.rs`,
`src/runtime/Cargo.toml`, `Cargo.toml`, `Cargo.lock`, `scripts/build/unified.ts`,
`scripts/build/flags.ts`, `scripts/build/bun.ts`, `scripts/build/deps/highway.ts`,
`scripts/rust-test.ts`, `scripts/verify-baseline-static/allowlist-x64.txt`,
`scripts/verify-baseline-static/allowlist-x64-windows.txt`, `LICENSE.md`,
`docs/project/license.mdx`, `docs/runtime/hashing.mdx`, `packages/bun-types/bun.d.ts`,
`bench/snippets/crypto-hasher.mjs`, `test/js/bun/util/blake3-test-vectors.json`,
`test/js/bun/util/bun-cryptohasher.test.ts`, `test/js/bun/util/csrf.test.ts`,
`test/js/node/crypto/crypto.test.ts`, `test/js/node/crypto/crypto-hmac-algorithm.test.ts`,
`test/js/bun/jsc-stress/fixtures/simd-baseline.test.ts`,
`test/integration/bun-types/fixture/hashing.ts`.

### 2026-11-19: `bun upgrade <version>` installs one release of Bun, newer or older

`bun upgrade` installed the latest stable release or the latest canary build, and nothing else.
`bun upgrade 1.3.5` answered `error: This command updates Bun itself, and does not take package
names`, with the note to run `bun update 1.3.5`. The way to another version was the install
script with the tag, `curl -fsSL https://bun.com/install | bash -s "bun-v1.3.5"`, which is the line
the docs have for it. Someone who goes back one release after an upgrade, or who looks for the
release that broke something, copies that line each time. A comment on oven-sh/bun#17390 asks for
`bun upgrade --version 1.2.0`, and a search of public code on GitHub finds that command line in
156 files, where it fails today. Now the command takes a version.

```sh
bun upgrade 1.3.5            # that release, in place of the running one
bun upgrade v1.3.5           # the same
bun upgrade bun-v1.3.5       # the same, by the name of its tag
bun upgrade --version 1.3.5  # the same, as Deno spells it. --version=1.3.5 too
bun upgrade 1.3.5 --profile  # its build with debug symbols
```

- A version is three numbers, with `v` or `bun-v` in front or with nothing. These are the
  spellings that `install.ps1` takes. `--version` with a version after it is the same as the
  version alone.
- The release is looked up by its tag, with `GET /repos/oven-sh/bun/releases/tags/bun-v1.3.5` on
  `api.github.com`. So a chosen version is one request to the API and one download,
  `GITHUB_API_DOMAIN` and `GITHUB_TOKEN` apply to it, and what follows is the code of
  `bun upgrade`: the SHA-256 of the download against the digest that GitHub lists for the asset,
  `unzip`, a run of the new executable to see that it reports the version, and the swap.
- GitHub lists a digest from bun-v1.2.16 on. An older release is installed with one more line,
  `warn: GitHub has no checksum for Bun v1.2.0, so the download is not verified`. The install
  script checks the digest of no release.
- On an x64 CPU without AVX2 a chosen version is the `-baseline` build of the release. Before
  v1.4.0 the build without a suffix needs AVX2, and the install scripts choose in the same way.
  `bun upgrade` without a version asks for the names it asked for before.
- The flags that go with a version are a closed list: `--stable`, `--profile` and the three that
  choose the certificate store. Any other flag beside a version is refused before a request, and
  the error names it. `bun upgrade 1.3.5 --dry-run` would otherwise install 1.3.5, because the
  command reads no such flag. `--canary` beside a version has an error of its own, and so has a
  second version.
- A flag other than `--version` that has a version for its value is refused on every line,
  because `bun upgrade --to=1.3.5` installed the latest release. `bun upgrade --version=1.3.5`
  did that too, and installs 1.3.5 now. A `--version` without a version after it is refused. It
  was ignored, and the latest release was installed.
- A release build that is asked for its own version says `You're already on Bun v1.4.6` and
  exits with 0, without a request. A canary build with that number installs the release.
- It prints `Installing Bun v1.3.5. You're on v1.4.6` first. At the end an older release gets
  `Downgraded.`, `Release notes for Bun v1.3.5`, the commit log from the older tag to the newer
  one, and on a release build the install script line that goes back to the version it
  replaced. A newer release gets the text of `bun upgrade`.
- Errors with exit code 1: a version that no release has (the error names the host that
  answered and the tag), a release without a build for this platform (it names the zip), an
  answer that is the release of another tag, and a lookup or a download that is refused (it
  names the URL and the status). Where the old message names the install script, the new one
  names it with the version, also when the download was fine and the executable could not be
  replaced.
- Words of two kinds that are nearly a version get a note of their own in place of
  `Use bun update`: `canary`, `stable` and `latest` are told the flag, and digits with dots such
  as `1.3` are told that a version has three numbers. Every other word is still the name of a
  package, so `v8` and `1.3.5-beta.1` get the error they got.
- `bun upgrade`, `--stable`, `--canary` and `--profile` without a version do what they did.

oven-sh/bun#14706 added `bun upgrade <version>` in 2024 and was closed in 2025. It replaced the
flags `--canary` and `--stable` with the words `canary` and `stable`. The comment at the close
says that this breaks users, and that the install script already installs a version. This commit
removes no flag and takes no word but a version. What the command does and the script does not:
it replaces the executable that runs it, wherever that is installed, it checks the digest, and it
runs the new executable and compares its version before the swap. The script puts its argument
into the URL as it is, so `bash -s 1.3.5` is a 404, and its only run of the new executable is
`completions`, with the result thrown away. oven-sh/bun#8073 (a way back after `bun upgrade`,
15 thumbs up) and oven-sh/bun#2943 (a choice among installed versions, 14 thumbs up) are not
answered by this and stay open: nothing here records what was installed before, and nothing
keeps two versions.

What it costs, measured on two release builds from one toolchain (linux x64, ThinLTO, not
canary): the commit before this one, and this one.

- The executable is 156,883,136 and 156,895,424 bytes stripped, 12,288 more. `.text` grows by
  8,704 bytes and `.rodata` by 4,096. The symbols of `upgrade_command` in `bun-profile` are
  21,724 and 31,042 bytes (`llvm-nm -S`): `exec` 630 to 3,736, `_exec` 19,072 to 24,147, and
  1,274 in eight new symbols.
- Other commands run the same code. The disassembly of `cli::start`, `command::start`,
  `command::which`, `command::create_context_data` and `arguments::parse` is 6,478 lines in
  both builds, and no line differs once the addresses are taken out. `bun-profile --version`
  under `qemu-x86_64 -one-insn-per-tb` runs 63,823 instructions of the executable in both
  builds, the same number in every function, and 196,405 and 196,487 in the loader and libc,
  which depend on where the linker put things. System calls and allocator calls are the same for
  `bun --version` (91 and 6), `bun exec --help` (91 and 19) and `bun run --help` (93 and 121).
- `bun upgrade` without a version sends the same requests and prints the same text. Against a
  local release server that logs each request, `bun upgrade` (the whole install, with
  `BUN_DRY_RUN=1`), `--stable`, `--profile`, `--stable --profile` and `bun-types --dev` give the
  same request lines, with their headers, and the same stderr on both builds. `--help` differs
  by the usage line and the new example.
- A word that is refused costs what it cost. `bun upgrade bun-types` is 95 system calls
  (`qemu-x86_64 -strace`), and 29 calls into the allocator with 7 frees (`gdb`), on both builds,
  and 295 more instructions of 290,286.
- A chosen version is two requests, and the lookup is answered with 200 at once.

How it is built.

- `ExactVersion` in `src/runtime/cli/upgrade_command.rs` is three numbers that print as `1.3.5`
  and have an order. `ExactVersion::parse` gives the word to `bun_semver::Version::parse_exact`,
  the parser of `bun pm version`. That parser also reads `=1.3.5`, `01.3.5`, a prerelease and
  build metadata. So a word is a version only if it is the tag `bun-v1.3.5` written again from
  the three numbers, or that tag without `bun-`, or without `bun-v`.
- `UpgradeCommand::exec` has the loop that refuses every argument without `--` in it as the name
  of a package. The version is read in that branch, in front of the error, and the loop now
  looks at the flags too: `--version` and its value, a flag whose value is a version, and the
  first flag that is not on the list for a line with a version. All of it is in `exec`, before
  the HTTP thread starts. The parser of the command line is not used for it. It knows the flags
  of `bun run` for this command, more than a hundred, and does not say which ones the command
  reads.
- `enum Release { Latest, Exact(ExactVersion) }` goes to `_exec` and to the one lookup of a
  release. That function was `get_latest_version` and is `get_release`. For `Latest` it writes
  the URL it wrote. For `Exact` it writes the path of the tag and has exits of its own.
- The chosen release is read from `oven-sh/bun`. The latest release is still read from
  `oven-sh/bun-releases-for-updater`, whose README says that it exists to tell `bun upgrade`
  what the latest version is, and calls that leftover technical debt. The two hold the same zip
  for linux x64 where it was compared (bun-v1.2.18 and bun-v1.4.5), and not always for macOS:
  for bun-v1.2.18 the `bun-darwin-aarch64.zip` of the mirror is 21,442,379 bytes and the one of
  `oven-sh/bun` is 21,447,857, with another SHA-256. The install scripts download from
  `oven-sh/bun`.
- `Build` is the name of a zip and of the executable in it. Its four constants are the default
  build, `-profile`, `-baseline` and `-baseline-profile`, and they replace the four constants
  that held the first two. `Build::of` asks `std::is_x86_feature_detected!("avx2")` for a chosen
  version only.
- Each message that says `latest` or `is out` has a second arm for `Exact`. `ManualInstall`
  prints the install script for a `Release`, and the two messages for an executable that cannot
  be replaced use it in place of the constant.

Tests, in `test/cli/install/bun-upgrade.test.ts`. The release server of that file answered
every path with one release. It now answers the path of the latest release and the path of one
tag, answers a 404 for every other tag as `api.github.com` does, and keeps the path of each
request. Every process of the file now has proxy variables that name a closed port, with the
local server exempt, so a `bun upgrade` that goes on where a case expects a refusal cannot reach
GitHub and swap in a real build. One case that was there also holds the two request paths of
`--stable`. 41 new cases:

- Five spellings, `BUN_CANARY=1`, and `--stable` with `--profile` and a certificate flag: the
  requests are the lookup of the tag and the zip, and the zip is the `-profile` one when asked.
- On linux x64, the zip is the default one if `/proc/cpuinfo` has `avx2` and `-baseline` if not.
  Every other case takes either name, so the file does not depend on the CPU of the machine.
- Two installs that complete on a stand-in of the executable, one of an older and one of a
  newer version, with the whole text of the end.
- The version of the build itself: a canary build looks it up, a release build says that it is
  on it and sends nothing.
- A version that no release has, a release without assets, a release that answers with another
  tag, a lookup that answers 403, a download that answers 404, an install directory that cannot
  be written to (not as root), and the three cases of the digest.
- 24 command lines that are refused before any request, each with its whole message: two
  versions, `--canary`, `--version` without a version, flags that nothing reads, words that are
  nearly versions, and six words that are still package names.

With the source of this commit taken out, 35 of the 50 cases of the file fail on the debug
build: 34 of the new ones and the case for the help text. The six package names pass on both
sides and pin what does not change. With the commit 49 pass and one is skipped for root, on the
debug build, which is a canary build, and on a release build that is not. That second build is
the only one with the answer for the running version and with the line that goes back. The
skipped case passes when the file runs as another user.

Not done, and known.

- Windows and macOS did not run. `cargo check` passes for `x86_64-pc-windows-msvc` and
  `aarch64-unknown-linux-gnu`. The two cases that complete an install are skipped on Windows:
  the fake release there has to be the running executable, which reports its own version and
  no other, and the `--stable` case of the file already installs that one.
- On Windows the install script line for a version is the one of the docs,
  `iex "& {$(irm https://bun.com/install.ps1)} -Version 1.3.5"`, and the message says to run it
  in PowerShell. It does not paste into cmd.exe or Git Bash. The review of this commit proposed
  `powershell -c "& ([scriptblock]::Create((irm https://bun.com/install.ps1))) -Version 1.3.5"`
  for all three shells. Nobody ran that line, so it is not printed.
- No CI machine lacks AVX2, so the `-baseline` arm runs in no lane. It ran here on the release
  build: under `qemu-x86_64 -cpu Nehalem`, `bun upgrade 1.2.3` asks for
  `bun-linux-x64-baseline.zip` and installs from its folder, `--profile` asks for
  `bun-linux-x64-baseline-profile.zip`, and `bun upgrade` without a version asks for
  `bun-linux-x64.zip` as before. Under `-cpu Haswell` the version asks for `bun-linux-x64.zip`.
  A flag `--baseline` is not added. It is refused beside a version, like every flag that is not
  on the list.
- An x64 Bun under Rosetta 2 is not told apart. The install scripts check for it first and
  install the arm64 build. Here the CPU is asked for AVX2, and Rosetta says no before macOS 15.
  The review of this commit found that the `-baseline` zip for darwin x64 of the releases
  1.1.22 to 1.3.14 needs AVX2 all the same. If so, the new executable fails the run before the
  swap, and nothing is replaced. Not checked here.
- A release that is older than this commit does not take a version. After a downgrade the way
  to another version is the install script. A release build prints that line for the version
  it replaced, and the docs say so. The review of this commit found that `bun upgrade` itself
  crashes before any request in the 34 releases from 0.1.12 to 0.7.1 on glibc 2.41, so that
  from those the script is the only way. Not checked here. Whether those versions are refused
  is a question for a maintainer.
- Every release before 1.4.5 is in the range of one of the four security advisories that are
  published today. The docs have a warning with the link. The command prints none. Whether a
  downgrade should print one is a question for the owner of security.
- A release without a digest is installed with a warning and not refused. `REVIEW.md` says that
  a check whose prerequisite is missing fails the operation. On `oven-sh/bun` 195 releases
  have a linux x64 zip: 29 with a digest (bun-v1.2.16 to bun-v1.4.5) and 166 without. Refusing
  those would leave 29 versions to choose from. Two ways to a check for them: the
  `SHASUMS256.txt` that `oven-sh/bun` has beside the zips of a release, which is one more
  request and is not signed by anything the command can check, or one upload of the old zips
  again, after which GitHub lists digests and the command checks them as it is. This is a
  ruling for a maintainer.
- On a line without a version a flag that is not known is still ignored, as before:
  `bun upgrade --dry-run` and `bun upgrade --stabel` install the latest release. Refusing them
  turns command lines that exit with 0 today into errors. The install commands refuse a flag
  that they do not know (`bun install has no --x flag`). Whether this command should is a
  ruling for a maintainer too.
- The arguments are still read from the third word of the command line. So
  `bun --smol upgrade 1.3.5` and a `BUN_OPTIONS` with a flag are refused as before.
  oven-sh/bun#46007, open, rewrites that loop.
- Only whole versions are taken. `1.3` is told that a version has three numbers, and is not
  resolved to the newest 1.3 release.
- `bun --help` still lists the command as `Upgrade to latest version of Bun.`, and the zsh and
  fish completions are as they were. The bash completions offered `--version --cwd -v` for the
  command, and offer `--canary --stable` now.
- On a canary build the commit log link names the running side `bun-v1.4.6`, a tag that exists
  only after that release. The text of `--stable` has the same link.
- The patch touches a file that three open pull requests change, and each needs a merge by
  hand. Applied on oven-sh/bun#46007 it conflicts in 6 of its 33 hunks of `upgrade_command.rs`,
  all in the loop of `exec`. On oven-sh/bun#48792, which unpacks the Windows release in the
  process and looks canary up through the API with a parameter for the path, in 5 hunks and in
  4 of the test file. On oven-sh/bun#43643, which changes how the zip is unpacked, in 5 and 5.

A review of the diff before the push asked for three changes to what the command accepts, and
all three are in the commit: the closed list of flags where one flag was refused by name,
`--version` as a spelling where it was refused, and `oven-sh/bun` for the lookup where it was the
mirror. Its other points that are in: the messages with the URL and the status, the script line
after a downgrade and for an executable that cannot be replaced, the notes for words that are
nearly versions, the example in the help with the version of the build, the docs (the warning,
`bunx bun@1.3.3` to run a version without installing it, the sentence under Upgrading), the
proxy variables of the tests, and the cases that do not depend on the CPU. Not taken: a test
helper that exposes the table of builds, a run in `scripts/verify-baseline.ts`, the line for
three shells on Windows, a check for Rosetta, and `--stable` in the zsh completions.

Rebase notes. 79 patches onto oven-sh/bun ca7729d01a3, 14 commits after the base of 2026-11-18
(4ce14ba8b15). Upstream has 5 more commits since the rebase, and the stack is not on them.

- Zip in `Bun.Archive` (2026-11-06) stopped the rebase and did not build. oven-sh/bun#49187
  replaces zlib-ng with a DEFLATE codec in safe Rust, and `bun_zlib::InflateDecoder`,
  `ReturnCode` and `crc32_bytes` are gone. `src/zip` now inflates with `bun_zlib::Inflater`
  (`inflate_to_vec`, with the same room of one byte more than the entry declares) and takes
  CRC-32 from `bun_highway::crc32`, in its patch. `archive.test.ts` passes (282).
- Four more patches stopped the rebase where upstream added a line beside the line of the
  patch, and both lines are kept: `legalComments` (2026-09-29) and `import.meta.hot`
  (2026-11-05) beside the deferred `require` of oven-sh/bun#49117, trusted publishing
  (2026-10-02) beside a new module of the CLI, and BLAKE3 (2026-11-18) in four build scripts
  beside `highway_zlib.cpp` of oven-sh/bun#49187.
- Run on the debug build after the rebase: `archive.test.ts` (282), `bun-cryptohasher.test.ts`
  (154), `bun-serve-compress.test.ts` (22), `transpiler-cache.test.ts` (36),
  `bundler_comments.test.ts` (76) and `hot.test.ts` (52).
- `cargo clippy --workspace` and `cargo fmt --all --check` pass. The source lints pass (210) on
  the release build. On the debug build two of them run into their 5 second limit, as before.
  The bun-types test passes (30). The fork's three workflows were green for the push of
  2026-11-18.
- Only the tip of the stack was built, as before.

Files: `src/runtime/cli/upgrade_command.rs`, `src/runtime/cli/mod.rs`, `docs/installation.mdx`,
`docs/guides/util/upgrade.mdx`, `completions/bun.bash`, `completions/bun-cli.json`,
`test/cli/install/bun-upgrade.test.ts`.

### 2026-11-20: `clean` for `Bun.build` and `bun build --clean`, an `outdir` with nothing but what the build wrote

A build adds files to `outdir` and writes over them. It removes none. With `--splitting`, or with
a `[hash]` in a name, each build that changes a chunk leaves the chunk of the build before it, and
each rebuild of watch mode does too. oven-sh/bun#4655 (open since September 2023, 18 thumbs up,
no objection in it) asks for `clean: true`. Until now `bun build --clean` and
`Bun.build({ clean: true })` were accepted and ignored. What a project writes today is
`rm -rf dist &&` in front of the build, which empties the directory before a build that can
fail. A script that calls `Bun.build` can remove what is not in `result.outputs` in a few lines.
`bun build` has no place for those lines, and nothing runs between two rebuilds of
`bun build --watch`. So what the bundler adds is the flag, the same thing in watch mode, and a
refusal where the directory is not one to empty.

```ts
await Bun.build({
  entrypoints: ["./src/index.tsx"],
  outdir: "./dist",
  splitting: true,
  clean: true,
});
```

```sh
bun build ./src/index.tsx --outdir dist --splitting --clean
bun build ./src/index.tsx --outdir dist --splitting --clean --watch
```

- After the build, `outdir` holds the files of that build, and a `.git` at its top if there was
  one. Everything else is gone: files, directories, links.
- The stale files are found before the first write and removed after the last one. A build that
  fails before that removes nothing: not for a syntax error, a type error of `--check`, an import
  that does not resolve, or a file of the bundle that cannot be written. Until the end, the old
  chunks are there beside the new ones, so an old entry point finds its old chunks.
- A file that the build writes again is written over, as without the option. That is every
  chunk, its source map, its file of legal comments, every asset, and a metafile that is in
  `outdir`. On a rebuild of unchanged sources with 200 outputs in four directories, 200 of 200
  files keep their inode and no `unlinkat` is made.
- Some files are removed and made again, and are absent in between. The bytecode of a chunk
  (`.jsc`) is removed before the writes, because whether it is written is known only once it is
  made, and a stale one must not stay beside new code. What the caller of the linker writes
  afterwards is removed with the stale files and then written: the `.d.ts` and `.aot.ts` files
  of `--dts`, and the `package.json` of `bun compile --library`.
- A symbolic link in `outdir` is removed, and what it leads to is not touched. A link at the name
  of an output, or of a directory that the build writes into, is removed before the writes, and
  the build makes a file or a directory of its own there. Without `clean` the build writes
  through such a link. Vite's `emptyOutDir` removes links the same way.
- The `.git` at the top stays because Vite keeps it: an `outdir` can be the checkout of the
  branch that is deployed. A `.git` further down is not kept. A mount point below `outdir` stays
  too, with what is in it: a volume that is mounted at `dist/uploads` is not emptied.
- What goes with the rest: the files of another build that writes to the same `outdir`, files
  that a script copied there before the build, and files that a plugin wrote there in `setup()`,
  `onStart()`, `onResolve()` or `onLoad()`. A plugin writes its files in `onEnd()`, which runs
  after the removal. A `BuildArtifact` of an earlier build whose file is gone fails with `ENOENT`
  when it is read.
- With `--watch`, and with `watch: true`, every rebuild does the same. With
  `bun build --watch --clean` nothing can copy a file back between two rebuilds. The docs name
  three ways around that: an `outdir` of its own for the bundle, an import that makes the file
  an asset, and `Bun.build({ watch: true })` with the copy in its loop.
- The build fails, and removes and writes nothing, if `outdir` is or contains the working
  directory, the project directory, the home directory, the bun executable or the script that
  called `Bun.build`:
  `error: refusing to clean outdir ".": is or contains the current directory`, with a note that
  says what the option removes. If `outdir` is a link, the message has where it leads:
  `refusing to clean outdir "out": resolves to "/app/lib", which contains ...`. The first four
  are the directories that `bun pm cache rm` refuses, and both commands now ask one function.
- It also fails if `outdir` contains a source file of the bundle, an entry point or a module, a
  stylesheet or an asset that it imports:
  `error: refusing to clean outdir "lib": contains "/app/lib/value.ts", which the build reads`.
  A path that a plugin or the `files` option names is made real first, so `/app//lib/value.ts`
  is found too.
- The bundler does not know every file that a build reads. A macro and what it reads, a
  `tsconfig.json` (also one that another `extends`), a `package.json`, a file that is imported
  only for its types, and a file that a plugin reads by itself are not seen, and an `outdir` that
  holds one of them is cleaned. The docs and the types say so.
- If a stale file cannot be removed, the build fails with that error, and its own files are
  written by then.
- `--no-clean` turns `--clean` off, wherever it is on the command line. `bun build` ignores a
  flag that it does not know, so without it `bun run build --no-clean` would still remove files.
- Refused before any work, with exit code 1: `--clean` without `--outdir`, which includes
  `--outfile` (`--clean requires --outdir`), with `--no-bundle`, with `--app`, and with a
  `--compile` that makes an executable. `Bun.build()` throws for `clean: true` without `outdir`
  (`clean requires outdir`) and with a `compile` that makes an executable
  (`clean cannot be used with compile`). The value has to be a boolean: `clean: "false"` throws,
  where most options of `Bun.build` take it as `true`.
- `compile` with `target: "browser"`, which writes one HTML file for each page, takes the
  option. So does `bun compile --library`, for its folder.
- A plugin that sets `build.config.clean` in `setup()` turns it on.

How it is built.

- The linker's writer does it, `write_output_files_to_disk` in
  `src/bundler/linker_context/writeOutputFilesToDisk.rs`. It is the one place that
  `bun build --outdir`, `Bun.build({ outdir })` and the rebuilds of both watch modes pass
  through, on the bundle thread and not on the JS thread, and it runs only after scan, parse,
  type check and link succeeded. After it has opened the directory it calls
  `find_stale_outputs`, and at its two ways out with success it calls `remove_stale_outputs`.
  Everything goes through the handle that the files are written through.
- `find_stale_outputs` reads the real path of the directory from that handle and stops the build
  if it cannot. It asks `bun_sys::first_protected_in` (new, in `src/sys/dir.rs`) about the five
  paths. That function is the loop that `protected_in` of `bun pm cache rm` had, moved below the
  runtime, and the command passes it its five entries as before. Then it compares the path of
  every input of the graph with the real path of `outdir`. The resolver follows links, so its
  paths are real. When the build has a plugin or the `files` option, each path goes through
  `realpath` first.
- What stays is a set of names that are fixed before the first write: the path of every chunk,
  its `.map` when source maps are linked or external, its `.LEGAL.txt` when it has legal comments
  for a file, the `.map` files of a standalone HTML build, the assets, and the metafiles. A path
  is normalized part by part, and each directory above a kept file is in the set as a directory.
- `find_unkept` lists each directory once. A regular file at a kept name stays. A directory above
  a kept name is opened without following a link, and listed in turn. What is at a kept name and
  is of another kind is removed at once with `Dir::delete_tree`, and so is the bytecode of a
  chunk. Every other entry goes on a list. No entry is `stat`ed, unless the file system does not
  say what an entry is.
- Where names differ only by case, an entry of the list can be the file of a kept name that the
  listing does not have under that spelling. Removed after the writes, it would take the new file
  with it. So a kept name that the listing lacks is looked up once, and if it is there, the
  entries of that directory are removed before the writes and not after.
- `remove_each` goes through the list when the files are written. For a directory it asks
  `rmdir` first: a mount point answers `EBUSY` before the kernel looks inside, and is left. The
  rest goes to `Dir::delete_tree`. It goes on past what it cannot remove and fails the build with
  the first error.
- `BundleV2::clean` is an `Option<Box<CleanOutputs>>`, and `CleanOutputs` is what the caller
  knows and the writer does not: the script that called `Bun.build`, and for `bun build` the
  metafiles that the command writes into `outdir` afterwards. It is not a field of
  `BundleOptions`. That struct has no padding left, and every `Transpiler` of every `bun run`
  has one. `BundleV2::generate_from_cli` takes it as a parameter, and the task of `Bun.build`
  sets it beside the plugins.
- The test for a `compile` that makes a page and not an executable was written out in
  `js_bundle_completion_task.rs`. It is `Config::compiles_standalone_html` now, for that place
  and for the new error.

What it costs, measured on two release builds from one directory and one toolchain (linux x64,
ThinLTO): the commit before this one and this one.

- A build without the option makes the same system calls. `bun build --outdir dist --splitting`
  of two modules into a directory with one stale chunk: 20 `openat`, 22 `close`, 12 `getdents64`,
  0 `unlinkat`, 2 `readlink`, 5 `fstat`, 2 `mkdirat` and 7 `write` on both builds, in three runs
  each under `qemu-x86_64 -strace`. `Bun.build` with the same options: 28, 28, 14, 0, 3, 8, 2
  and 7 on both.
- In the writer, the path from the return of `make_open_path` to the next call is 7 instructions
  before and 14 after (`objdump`): two loads, a test of the pointer, a branch that is not taken,
  and the stores of an empty list. Each of the two ways out has one more compare and one more
  branch that is not taken. The calls of the new functions are in cold blocks.
- `BundleV2` grows from 1544 to 1552 bytes and the `Config` of `Bun.build` from 1960 to 1968,
  one of each for a build. `BundleOptions` (1712), `Transpiler` (3152), `LinkerOptions` (128) and
  the CLI's `BundlerOptions` (696) are as they were (an array type of that size in each crate,
  and the error of `cargo check`).
- `Bun.build()` reads one more option: 49 property reads of the config before, 50 after, and the
  new one is `clean` (a `Proxy` that counts).
- The stripped executable is 157,312,952 and 157,333,432 bytes, 20,480 more. `.text` grows by
  15,616 bytes and `.rodata` by 4,096 (`size -A`). In `bun-profile`, `write_output_files_to_disk`
  is 17,189 and 17,648 bytes, and the new functions are 4,545 (`find_unkept`), 4,295
  (`find_stale_outputs`), 2,177 (`KeptOutputs::keep`), 1,008 (`remove_each`) and 1,522 for the
  hash table of the names (`nm -S`). `parse_build_command_options` grows by 333.
- With the option, a build of 200 entry points into four directories, with nothing stale: 10
  more `getdents64` (two for each of five directories), 5 more `readlink` (the real paths of
  `outdir` and of the four directories it is compared with), 8 more `openat`, and no `unlinkat`.
  With 1,000 stale files in two directories it makes 1,003 `unlinkat`, with 2,000 it makes 2,003.

Tests. 40 new cases, in the files that were there.

- `test/bundler/cli.test.ts`, 27 cases in `describe("--clean")`. Three builds of one project:
  without the flag a stale chunk, a nested directory, a file and two `.git` directories stay,
  with `--clean --no-clean` in both orders they stay too, and with `--clean` only the top `.git`
  and the two files of the build are left. A second name (a hard link) for every file of a build
  with linked source maps, linked legal comments, an asset and two metafiles: after a rebuild
  each file has two links, so none was removed and made again. The same for bytecode and
  declaration files, which have one. A link to a directory (a junction on Windows) and a link to
  a file, also at the name of an output, that go without their targets. A build that fails
  before it writes, and one that fails while it writes (a source map whose name is too long),
  which both leave the stale files. The exact tree of a build with every kind of file. Five sets
  of options for which a cleaned directory has the names and the bytes of a build into an empty
  one, also when it is cleaned a second time, two of them with an HTML entry point and one of
  those a standalone page. Twelve command lines that are refused, each with its whole message
  and the tree unchanged, one of them an `outdir` that is a link. One rebuild of
  `bun build --watch`.
- `test/bundler/bun-build-api.test.ts`, 12 cases in `describe("clean")`: the same three builds
  with `undefined`, `false` and `true`, a failed build, a build that fails while it writes, two
  metafiles that keep their links, an `outdir` that holds an import, one that holds a file that
  a plugin names with `//` or `/./` in its path, one that holds the script that calls
  `Bun.build` (in a child process), a plugin whose files from `setup()` and `onStart()` go and
  whose file from `onEnd()` stays, a plugin that sets the option, a standalone HTML build, and
  five calls that throw.
- `test/bundler/bun-build-watch.test.ts`, one case: a rebuild of a watcher with `clean: true`.
- On bun 1.4.3, 25 of the 27 CLI cases and 10 of the 12 API cases fail, and the watch case
  cannot run there. The four that pass on both pin what does not change: a build that fails, in
  either way, removes nothing.
- On the debug build the three files pass whole (94, 116 and 38 cases), and so do the
  `bun pm cache` cases of `bun-pm.test.ts` (57), `bun-build-dts.test.ts` (11) and
  `metafile.test.ts` (66).
- Run by hand on the debug build, because a test cannot set them up: a bind mount below
  `outdir`, which stays with its file while the stale files beside it go, and a build by a user
  who may not remove a stale directory, which writes its files and then fails with
  `Permission denied: removing "locked" to clean outdir "dist"`.

Not done, and known.

- Windows and macOS did not run. `cargo check` passes for `x86_64-pc-windows-msvc` and
  `aarch64-apple-darwin` with the three crates that changed and everything below them. The test
  of a link to a file is skipped on Windows, where such a link needs a privilege. The test of a
  junction is not skipped and has not run there.
- The step for names that differ only by case did not run: this machine has no file system
  without case. On Linux it does nothing, because a name that the listing lacks is not there.
- `.d.ts`, `.aot.ts` and the `package.json` of `--library` are removed and made again, and with
  `--dts` the type check is between the two. The review of this commit shows how to keep them:
  the type check hook (`options::TypeCheck`) would hand its files to the linker as additional
  output files. That changes upstream's declaration path in five files and was left.
- A build that fails after the bundle is written has removed the stale files by then: a
  declaration outside `--root`, or a metafile that cannot be written.
- The guard finds a source file of the bundle by its path, and nothing else that a build reads.
  The list of what it does not see is in the entry above and in the docs. A record of every file
  that a build reads does not exist in the bundler.
- A mount point is kept only where the walk meets it: at the top of `outdir` or in a directory
  that the build writes into. One that is deeper in a stale directory is emptied, by
  `Dir::delete_tree`, as `bun pm cache rm` would.
- `bun build --no-bundle --outdir dist --clean` is refused and not served. That mode is written
  by the CLI alone, its names have no hash by default, and it has no rebuild. A `compile` to an
  executable with `outdir` in `Bun.build` is refused too: the executable is written later, on
  the JS thread.
- The command prints nothing about what it removed, and there is no dry run, no list of names to
  keep and no folder to copy from. webpack has `keep` and `dry`, Vite copies `publicDir` after
  it empties. For `bun build --watch --clean` that is the missing half, and it is a feature of
  its own.
- Two builds that write to one `outdir`, such as a client and a server bundle, cannot both have
  the option: the second removes what the first wrote. The docs say so.
- The option is not the default. Electroid asks in the issue whether it should be. It deletes
  files, so it is off until somebody turns it on.
- `bun build` still ignores a flag that it does not know, so `--clean --dry-run` removes files.
  Refusing unknown flags is a change for every `bun build` command line and was left.
- The build scripts of the three `bun init` templates still call `rm(outdir)`. They empty the
  directory before the build, which is not what this option does, so they were left.
- `bunfig.toml` has no section for `bun build`, so the option has no place there
  (oven-sh/bun#18290).
- The patch does not apply to oven-sh/bun alone. It stands on two patches of this stack: the
  files of legal comments (2026-09-29), which it keeps, and `Bun.build({ watch: true })`
  (2026-10-09), which one of its tests uses. It calls `Dir::get_fd_path` and `getcwd_z`, which
  the open pull requests oven-sh/bun#49146, oven-sh/bun#38365 and oven-sh/bun#40372 remove.

A review of the diff before the push did not pass the first version. In that one the stale files
were removed before the first write, a metafile was removed and made again, the guard compared
paths as they were written, and the docs promised more than the code did. On its debug build the
review deleted a file that a plugin named with `//` in its path, the script that called
`Bun.build` with `outdir: import.meta.dir`, and the files of a volume that was mounted below
`outdir`, and `--clean --no-clean` removed files. All of that is changed in this commit: the
removal after the writes, the value in place of the flag, the metafiles that stay, `realpath`
for the paths of plugins, the script among the refused paths, the mount point, `--no-clean`, the
messages with the real path and a note, the error of `--compile --clean`, the hard links in the
tests where inodes were compared, and the docs, which now list what the guard does not see and
where a plugin writes. Not taken: declarations through the linker, a rename of the stale files
that a failed build could undo, a debug check of the kept names against every file that the
writer writes, a guard for macros and for `tsconfig.json`, and a port to oven-sh/bun without the
two patches below it. The review asked for a second review of the changed commit. That one has
not run.

Rebase notes. 80 patches onto oven-sh/bun 7bb427f3be9, 8 commits after the base of 2026-11-19
(ca7729d01a3). Nothing was dropped.

- Cursors for `Bun.SQL` (2026-10-26) stopped the rebase and was ported. oven-sh/bun#49292 names a
  request of the PostgreSQL pipeline by a `Turn` that only `Pipeline::push` makes, and a queued
  query holds a `Seat` (the connection and the turn) where it held the connection. The cursor
  patch now keeps `Place::Suspended` beside `Place::Queued(Seat)`, `enqueue_fetch` returns the
  seat of the request it queues again, and the two callers of `queued()` pass it. A rejected
  cursor statement is unqueued by its turn. The four pipeline tests of the patch name requests
  by turn and push a `char`, as upstream's do. `postgres-cursor.test.ts` passes (106), and
  `bun run rust:test -p bun_sql` passes (27).
- Response compression for `Bun.serve` (2026-09-04) rebased without a conflict and did not
  build. oven-sh/bun#49205 replaces the zstd C library with a codec in Rust, and
  `bun_zstd::is_error`, `bun_zstd::Result` and the optional level are gone. `encode` now calls
  `bun_zstd::compress_append(&mut out, input, ZSTD_LEVEL)`, which reserves the bound itself. The
  fix is in its patch. `bun-serve-compress.test.ts` passes (22).
- BLAKE3 (2026-11-18) stopped the rebase in five files where oven-sh/bun#49205 added
  `highway_zstd.cpp` beside the line of `highway_blake3.cpp`: two build scripts, the two
  allowlists of the baseline check and `simd-baseline.test.ts`. Both lines are kept.
  `Bun.INI.parse()` (2026-08-19) stopped it in `Cargo.lock`, where the same pull request added
  a crate beside `bun_ini`.
- Run on the debug build after the rebase: the files above, `bun-cryptohasher.test.ts` (154),
  `s3-copy.test.ts` (41), `s3-metadata.test.ts` (38), `wire-frames.test.ts` (10),
  `valkey-gc.test.ts` (29), `valkey.test.ts` (80) and the BLAKE3 case of
  `simd-baseline.test.ts`. `sql-debug.test.ts` passes its 20 PostgreSQL cases. Its 3 MySQL cases
  fail on this machine, where the database refuses `root`.
- `cargo clippy --workspace` and `cargo fmt --all --check` pass. The source lints pass (211) on
  the release build. On the debug build two of them run into their 5 second limit, as before.
  The bun-types test passes (30), with `AOT_ENGINE_DIRECTORY` set to the engine of the build
  cache: one of its cases runs the bindgen, which looks for that folder. The fork's three
  workflows were green for the push of 2026-11-19.
- The rebased stack was pushed once before the feature, so that the port of the cursor patch
  was not only on this machine.
- Only the tip of the stack was built, as before.

Files: `src/bundler/linker_context/writeOutputFilesToDisk.rs`, `src/bundler/options.rs`,
`src/bundler/bundle_v2.rs`, `src/sys/dir.rs`, `src/options_types/context.rs`,
`src/runtime/cli/Arguments.rs`, `src/runtime/cli/build_command.rs`,
`src/runtime/cli/package_manager_command.rs`, `src/runtime/api/JSBundler.rs`,
`src/runtime/api/js_bundle_completion_task.rs`, `packages/bun-types/bun.d.ts`,
`docs/bundler/index.mdx`, `docs/bundler/plugins.mdx`, `docs/bundler/esbuild.mdx`,
`docs/snippets/cli/build.mdx`, `completions/bun-cli.json`, `completions/bun.zsh`,
`test/bundler/cli.test.ts`, `test/bundler/bun-build-api.test.ts`,
`test/bundler/bun-build-watch.test.ts`, `test/integration/bun-types/fixture/build.ts`.

### 2026-11-22: presigned POST for S3, `presignPost()`: an upload form with a policy for what it can upload

The one upload that Bun's S3 client could presign is a `PUT` URL, and whoever holds that URL can
put any bytes of any size under the key. Amazon S3 has a second way for a browser to upload, the
POST policy: a form whose fields carry a signed document that says how large the file can be,
what `Content-Type` it can have and which keys it can be stored under, and S3 checks the form
against it before it stores anything. oven-sh/bun#16667 (open since January 2025, 12 upvotes)
asks for it and lists what a project does without it: keep `@aws-sdk/s3-presigned-post` and the
AWS client next to Bun's for this one call, check the size in the browser, or send the upload
through its own server. oven-sh/bun#37148 (open) signs `content-length` into a presigned `PUT`
URL, which fixes one exact size and nothing else. No pull request has the policy. Now:

```ts
import { s3 } from "bun";

// on the server
const { url, fields } = s3.presignPost("avatars/1042/${filename}", {
  expiresIn: 600,
  acl: "public-read",
  conditions: [
    ["content-length-range", 1, 2 * 1024 * 1024], // 1 byte to 2 MiB
    ["starts-with", "$Content-Type", "image/"], // the browser says which image
  ],
  fields: { success_action_status: "201" },
});

// in the browser
const form = new FormData();
for (const [name, value] of Object.entries(fields)) form.append(name, value);
form.append("Content-Type", file.type);
form.append("file", file); // the file comes last
await fetch(url, { method: "POST", body: form }); // 201, or 400 EntityTooLarge, or 403 AccessDenied
```

`presignPost(path, options)` is a method of an `S3Client`, `presignPost(options)` of an `S3File`,
and `S3Client.presignPost(path, options)` takes the credentials of the environment or of its
options. Nothing is sent: the result is computed. The name, `conditions`, `fields` and the result
are what the issue proposes, and the example of the issue runs as it is written.

What it does, and the decisions in it.

- The result is `{ url, fields }`, which is what `createPresignedPost` of the AWS SDK for
  JavaScript and `generate_presigned_post` of boto3 return, so a page that was written for one of
  them takes Bun's answer as it is. `url` is the URL of the bucket:
  `https://s3.<region>.amazonaws.com/<bucket>` for path style,
  `https://<bucket>.s3.<region>.amazonaws.com/` for virtual hosted-style, and the `endpoint` with
  its path and the bucket for another service. `fields` has `key`, then the fields of the call
  and of its options, then `bucket`, `X-Amz-Algorithm`, `X-Amz-Credential`, `X-Amz-Date`,
  `X-Amz-Security-Token` for temporary credentials, `Policy` and `X-Amz-Signature`, with the
  names as the JavaScript SDK writes them.
- The policy has the `conditions` of the call first, as they are, and then one condition for each
  field of the result, that the form has this value. S3 refuses a form with a field that no
  condition covers, so this is what makes the answer a form that works, and it is what both SDKs
  do.
- `conditions` takes the four forms that S3 has: `["eq", "$field", value]`,
  `["starts-with", "$field", prefix]`, `["content-length-range", min, max]` and
  `{ field: value }`. Anything else throws where it is written, with the index of the condition:
  another operator, a field without its `$`, a value that is not a string, sizes that are not
  integers from 0 to `Number.MAX_SAFE_INTEGER` or that have `min` above `max`. The JavaScript
  SDK signs whatever it is given, and the mistake shows up as a 403 in a browser.
- The options that describe an upload are fields: `acl` is `acl`, `type` is `Content-Type`,
  `contentDisposition` and `contentEncoding` are their headers, `storageClass` is
  `x-amz-storage-class`, and each entry of `metadata` (2026-09-27) is `x-amz-meta-<key>`. The
  `acl`, the `storageClass` and the `metadata` that the client or the file was made with apply,
  with or without options. That is not what `presign(path)` does, which leaves them out when it
  has no options argument. The type that a file was made with, and the type that the extension
  of a key gives to an upload by Bun, do not apply: a condition that nobody wrote would refuse
  the `Content-Type` that the browser sends.
- `requestPayer` is not a field, because a form has none for it: the request that sends the form
  needs the header `x-amz-request-payer: requester`, which `fetch()` can send and an HTML form
  cannot. The option is accepted and does nothing, and the docs and the types say so.
- `fields` adds fields, `success_action_status` or `Cache-Control` for example. One of them
  replaces the field that an option stands for, in any case of its name. The fields that Bun
  writes, and `file`, throw, and so do an empty name, a value that is not a string and two names
  that differ only in case.
- `${filename}`. S3 puts the name of the uploaded file in its place, in the value of every field,
  before it reads the policy. So for a field with `${filename}` in it the policy says
  `starts-with` and the text in front of it: `avatars/1042/${filename}` accepts every key below
  `avatars/1042/`, and `contentDisposition: 'attachment; filename="${filename}"'` works. The
  JavaScript SDK does this for a key that ends with the variable and nowhere else. Only the key,
  the fields of the call and the fields of the options get the wider condition. `bucket` and the
  `X-Amz-*` fields are exact whatever their text is. The docs say what follows from it: a key
  that is built from the text of a user accepts more than that key if the text has the variable.
- A line break. A browser sends each line break of a value as CR LF. A lone CR or LF in a value
  of `fields` or of a condition is written as CR LF, into the field and into the policy, so that
  what the form sends is what the policy has. A key with a lone CR or LF throws, because a key
  is not text that Bun may change.
- A `\` in the key is a `/`, as in every request for the same path: `file.presignPost()` and
  `file.write()` name one object.
- The bucket is the one of the client, or the first part of the path for a client without one, as
  for a request. A `bucket` with a `/` in it throws: a request puts what follows the `/` in front
  of the key, and a form has one key. With `virtualHostedStyle` and an `endpoint`, the bucket is
  read from a host name of Amazon S3 or of R2, whatever `bucket` says, because that is where the
  form goes. For the host of another service the `bucket` option is needed, and the call throws
  without it: a name that is read from an unknown host is a guess, and a wrong one is a 403.
- `expiresIn` is in seconds, its default is 86400 and a number that is not greater than 0
  throws, all as for `presign()`, which also reads `"60"` as 60. The policy has the time of
  expiration without parts of a second, as boto3 writes it.
- A key over 1024 bytes and a bucket over 63 characters throw. So does a key that is not UTF-8,
  which a path that is given as bytes can be: the field and its condition would not be the same
  bytes. The same check is there for a session token and an access key of the environment, and
  has no test.

How it is built.

- `src/s3_signing/post_policy.rs` writes the policy and signs it, without JSC:
  `S3Credentials::presign_post` takes a `PostOptions` and returns the URL and the fields in the
  order of the form. The policy is written with `bun_core::fmt::format_json_string_utf8`, and the
  signature is one HMAC of its base64 text with the key that signs a request.
- `src/runtime/webcore/s3/post_policy_jsc.rs` reads `conditions` and `fields` into owned UTF-8
  before anything is signed, so a getter, a `Proxy` or a `toString()` of the caller runs once and
  cannot change what was already read. It also makes the result. A name of a field can be a
  number, so the object is filled with `put_may_be_index`.
- `get_presign_post_from` in `S3File.rs` is the one entry point, under the three methods. It
  takes its own reference to the store before it reads an option, as `presign()` does, because a
  getter can move the file.
- The host of a request and the signing key of the day were two blocks inside `sign_request`.
  They are `S3Credentials::host_and_path_prefix` and `S3Credentials::signing_key` now, which
  `sign_request` and `presign_post` both call. The check that keeps a bucket name from changing
  the host is in the first one and no longer relies on its caller: every byte of the bucket has
  to be one that a URL-encoded name has, except the `/`. The second one derives the day from the
  number that the cache is keyed by, so the two cannot differ, and it wipes the buffer that held
  `AWS4` and the secret.
- `bucket_in_endpoint` in `src/s3_signing/copy.rs` reads the bucket from the host with the parser
  that the copy patch (2026-10-25) has for its source.
- The table of built-ins of the ahead-of-time compiler has `presignPost` in the line of
  `%S3File%.prototype` (`src/codegen/builtins/data/own-properties.txt`), where `copyTo` is.
  `test/aot/builtins/own-properties.test.ts` fails without it, and its update mode wrote the
  line. The two methods of `S3Client` come into the table from the schema.
- For a program that never calls `presignPost()`, by the code and not measured: three more host
  functions, and one more name in each of the three tables of methods. A request is signed with
  the same hashes and the same cache as before, and with one allocation fewer when the client has
  no `endpoint` (a copy of the host that nothing read). No release build was made today, so the
  size of the executable was not compared.

Tests. 131 cases in the new `test/js/bun/s3/s3-presign-post.test.ts`, against the S3 server of
upstream's tests (`test/packages/s3-server`, oven-sh/bun#44054). That server was written before
this commit and without it: it verifies the signature of the policy, and it refuses a field
without a condition, a field that fails its condition, a file outside of `content-length-range`
and a policy that has expired.

- What is tested: the signer of the test against the known answer of the AWS documentation, the
  result and its order, an upload for each way to call it, each form of a condition at the
  server (400 `EntityTooSmall`, 400 `EntityTooLarge`, 403 `AccessDenied` with the condition in the
  message), 27 conditions and 17 `fields` that throw, each option as a field and as a property
  of the stored object, the defaults of a client and of a file, a field that replaces an option,
  Requester Pays with a bucket of another account (403 without the header, stored with it),
  `${filename}` in a key, in an option and in a field, the exact conditions of the signer's
  fields, text that JSON escapes, text that JavaScriptCore keeps as Latin-1, CR and LF, a
  backslash, the limits at 1024 and 1025 bytes and at 63 and 64 characters, `expiresIn` and a
  policy that the server's clock has passed, a session token, a form that was changed after it
  was signed, another secret, missing credentials in a child process, seven shapes of `url` with
  their regions, the host names of Amazon S3 and of R2, 13 places where script of the caller
  throws while the options are read, and a getter that shortens the list of conditions.
- 130 of the 131 fail on Bun 1.4.3. The other one checks the test's own signer. The file passes
  in three random orders (`--randomize --seed`) and with `BUN_JSC_validateExceptionChecks=1`.
- Rows in the files that were there: `s3-moved-store.test.ts` (three: the call after the store
  was moved, and a getter or a `toString()` that moves and frees the store while the options are
  read), `s3-numeric-options-coerce.test.ts` (nine, the table of `presign()` for `expiresIn`),
  `s3-argument-validation.test.ts` (two rows and the list of the prototype) and
  `s3-metadata.test.ts` (the invalid metadata that an upload refuses). With the new file the five
  pass on the debug build (225).
- Every snippet of the docs and of the JSDoc ran as it is written, in a child process with the
  credentials in its environment, against the same server: 11 calls and 12 uploads, with the
  statuses that the docs name (204, 201, 400 `EntityTooSmall`, 400 `EntityTooLarge`, 403).
- Also run on the debug build: the 25 files of `test/js/bun/s3` (725 pass, and 277 are skipped,
  most of them for the credentials of a real service). The type tests pass (30), with new lines
  in the S3 fixture for each overload, for `as const` lists and for six calls that must not
  compile. The source lints pass on the release binary (210). `cargo fmt`, `clang-format`,
  prettier and `bun fmt` are clean, `cargo clippy` has nothing for `bun_s3_signing` and
  `bun_runtime`, and no comment of two lines or more is new in `src/`, which is the rule of
  upstream's comment-cop workflow.
- The tables: `test/internal/builtins-table/` (149 pass, one skipped, in 33 minutes on the debug
  build), and of `test/aot/builtins/` the files `own-properties` (16), `realm-agreement` (8),
  `native-contract` (6), `module-exports` (6), `name-classes` (4), `proven-returns` (3),
  `omitted-operands` (2) and `classes-with-inspect-method` (1).
- What failed, and why it is not the commit. `s3-list-objects.test.ts` runs its cases at the same
  time, and one of them parses a large listing for 7 seconds on the debug build. One to three
  of the others run out of their 5 seconds next to it, other ones in each run, and the one that
  was tried alone passes in 37 ms. `test/js/web/fetch/fetch.test.ts` was run for the change of
  `sign_request`: 385 pass, three need the internet, and seven run out of 5 seconds on the debug
  build with three other test files beside them.

Not done, and known.

- It was not run against Amazon S3, R2 or MinIO. What this entry and the docs say of the service
  (the 20 KB of fields, the statuses, `${filename}` in every field, CR LF) is from the AWS
  documentation and from upstream's model of it. What it says of the two SDKs is from their
  sources as remembered, and was not run today.
- Amazon S3 refuses a form with more than 20 KB of fields in front of the file, and the policy
  repeats every field in base64. Bun does not count. The docs and the types give the limit.
- No option stands for a checksum, for server-side encryption or for tags. They are fields of
  the form (`x-amz-checksum-sha256`, `x-amz-server-side-encryption`, `tagging`), and `fields`
  takes them.
- `expiresIn` has no upper limit, as in `presign()`. What Amazon S3 answers to a policy that is
  good for longer than the credentials that signed it was not tried.
- `options` that is not an object is no options, and `expiresIn` is read as a 32-bit integer
  (`1.5` is 1, `Infinity` is 2147483647). Both are what `presign()` does, and the tests pin them.
- The time of the form is the time of the call. There is no option for another time.
- Windows and macOS did not run. The workspace passes `cargo check` for
  `x86_64-pc-windows-msvc` and `aarch64-apple-darwin`, and nothing in the commit is specific to a
  platform.

The review. The finished first cut went through a review before the push: six readers, each with
one concern (the protocol, the native code, the change of `sign_request`, the API with its types
and docs, the tests, and inputs that are meant to break it), and a second reader for each who
tried to refute what the first one found. 42 findings, of which 34 stood, many of them one
finding from two sides. Taken: the `\`, the bucket of a virtual hosted-style host, the line
breaks, the bytes that are not UTF-8, the exact conditions for the signer's fields, the `bucket`
with a `/`, a set in place of a quadratic search for two fields of one name, the day that
`signing_key` took twice, the host check that relied on its caller, the comments that the split
had left in the wrong function, `readonly` in the types and `type` stated again for this call,
the docs (the CORS rule that `fetch()` needs, a key with the id of the user in front of
`${filename}`, Requester Pays, the 20 KB) and the tests (the moved store, the guessed region, the
getters, cases that had read the object of another case). Refuted, and left: the way
`expiresIn` is read and `options` that is not an object, which are the contract of `presign()`
with tests that pin it, and a name with a `$` in the object form of a condition, which is the
name of a field to S3. One finding stood and was not taken: the 20 KB limit is written down
and not enforced.

Relation to open pull requests of upstream. This commit needs the metadata patch of 2026-09-27
and the copy patch of 2026-10-25 under it (`AmzHeaders`, `bucket_and_key!` and the parser of host
names), so a cherry-pick onto upstream is the three commits. Of the pull requests that the copy
entry lists, oven-sh/bun#46746 and oven-sh/bun#45440 were closed unmerged. Still open, and none
merged: oven-sh/bun#39210 rewrites `sign_request`, where this commit now has two calls in place
of two blocks. oven-sh/bun#44818 has a parser for the bucket of a host name, which
`bucket_in_endpoint` would call. oven-sh/bun#46863 gives an upload the `contentDisposition` of
its client, and the form would get it the same way. oven-sh/bun#37148 is about `presign()` and
touches no line of this commit.

Rebase notes. 82 patches onto oven-sh/bun 25c4fca9ea9, 7 commits after the base of 2026-11-21
(b15f51302d7). Nothing was dropped. 17 patches stopped the rebase, and eight more rebased
without a conflict and did not compile.

- oven-sh/bun#49146 makes `bun_paths::Path` the one type for a path. `resolve_path`, the
  `platform` types, `AutoAbsPath`, `is_sep_native` and the local `path_literal!` are gone, and
  most call sites that took a buffer from the pool build a `Path` now. This is most of the work
  of today's rebase, and every port is the same kind: `Path::resolve`, `Path::join`,
  `Path::relative` or `Path::from_parts` where the patch had `join_abs_string_buf` and a buffer,
  `is_sep` for `is_sep_native`, `into_portable()` or `to_portable_in_place` for the platform
  type. With a conflict: the `ignore` option of `Bun.Glob`, `append`, `--last-failed` (its cache
  directory is `user_cache_dir(leaf)` beside upstream's `find_cache_dir`), `#semver:`,
  `testMatch`, `bun pm sbom`, `--filter '[rev]'` (which finds git with the new
  `bun_which::which` and keeps upstream's `abs_posix_dir`), `jsr:`, `alias`, the piped script
  and `clean`. Without a conflict, and found by the compiler: the watch of `.env` files, the
  suggestion for a mistyped command, `bun serve` (its entry point is upstream's new
  `synthetic_entry_point`), `--watch-path`, `collectCoverageFrom`, `legalComments`,
  `--localstorage-file` and the HTML coverage report.
- oven-sh/bun#49407 deletes `ThisPtr`: a callback that can free its receiver takes
  `self: RefPtr<Self>`, and `ref_guard()` is gone. Ported: the encoded copies of a static route
  (compression), the git runner of `#semver:`, `redis.multi()` and the cursors of `Bun.SQL`.
- Two of the 17 conflicts were in the lines around a patch and changed no line of it: the reply
  of an S3 copy and the empty operand of the shell builtins.
- oven-sh/bun#49411 gives the resolver's debug indent an owner. The `jsr:` patch lost its
  `decrease_indent` calls.
- oven-sh/bun#49372 ports `URLPattern` to Rust and takes it out of the list of
  `DOMStructureSlot.h`, where yesterday's `JSPromiseRejectionEvent` is. The list was made again.
- Five files that were ported needed `cargo fmt`. Those lines went into their patches.
- Run after the rebase, before the feature: `cargo check` of the workspace for Linux,
  `x86_64-pc-windows-msvc` and `aarch64-apple-darwin`, a debug build, and 33 test files of the
  ported patches on it, among them `bun-build-api` (121), `bundler_comments` (76),
  `bun-add-filter` (148), `bun-install-git-deps` (206), `bun-pm` (194), `bun-pm-sbom` (22), `jsr`
  (92), `filter-workspace` (188), `run-eval` (82), `run_command` (41), `static-server` (10),
  `bun-test` (309), `coverage` (80), `test-last-failed` (8), `watch` (38), `hot` (53),
  `bun-serve-compress` (22), `bun-write` (122), `filesink` (94), `postgres-cursor` (106),
  `valkey` (80, and 1006 that this machine skips), `storage` (36), the shell's `rm`, `mkdir`,
  `touch`, `cp`, `mv` and `ls`, and the S3 files. Three compile cases of
  `bundler/cli.test.ts` ran out of 5 seconds beside three other files and pass alone. The six
  recursive scans of `glob/scan.test.ts` walk this checkout with its build directories and take
  27 to 30 seconds each on the debug build, against a limit of 30, as on earlier days.
- Only the tip of the stack was built, as before.

Files: `src/s3_signing/post_policy.rs` (new), `src/s3_signing/credentials.rs`
(`host_and_path_prefix`, `signing_key`, `unix_time`, `amz_date_at`), `src/s3_signing/copy.rs`
(`bucket_in_endpoint`), `src/s3_signing/lib.rs`, `src/runtime/webcore/s3/post_policy_jsc.rs`
(new), `src/runtime/webcore/S3File.rs` (`get_presign_post_from`),
`src/runtime/webcore/S3Client.rs`, `src/runtime/webcore/S3Client.bind.ts`,
`src/runtime/webcore.rs`, `src/jsc/bindings/JSS3File.cpp`,
`src/codegen/builtins/data/own-properties.txt`, `packages/bun-types/s3.d.ts`,
`docs/runtime/s3.mdx`, `test/js/bun/s3/s3-presign-post.test.ts` (new),
`test/js/bun/s3/s3-argument-validation.test.ts`, `test/js/bun/s3/s3-moved-store.test.ts`,
`test/js/bun/s3/s3-numeric-options-coerce.test.ts`, `test/js/bun/s3/s3-metadata.test.ts`,
`test/integration/bun-types/fixture/s3.ts`, `test/integration/bun-types/bun-types.test.ts`.

### 2026-11-23: `expect(image).toMatchImageSnapshot()`, visual regression tests in `bun test`

`Bun.WebView` takes a screenshot and `Bun.Image` writes an image, and `bun test` could not say
whether either is the picture it was yesterday. The matcher that Jest projects have for that is
`toMatchImageSnapshot()` of jest-image-snapshot (1,035,902 downloads from npm in the week to
2026-11-22). It does not run in `bun test`. It reads `this.snapshotState`, which is Jest's own,
and the first call ends with
`TypeError: undefined is not an object (evaluating 'snapshotState._counters')`, on Bun 1.4.3 and
on today's `main`. A project with image snapshots could not move its tests, and a new one had to
decode the two files and compare them by hand. No issue and no pull request of oven-sh/bun has
the matcher (searched for `toMatchImageSnapshot`, `jest-image-snapshot` and "visual regression").
Now it is a matcher of `bun:test`:

```ts
import { test, expect } from "bun:test";

test("the home page", async () => {
  await using view = new Bun.WebView({ width: 1280, height: 720 });
  await view.navigate("http://localhost:3000");

  expect(await view.screenshot()).toMatchImageSnapshot();
});
```

```ts
// Rendering differs a little from one machine to the next. Say how much is the same picture.
expect(screenshot).toMatchImageSnapshot({
  failureThreshold: 0.01, // at most 1% of the pixels
  failureThresholdType: "percent",
  customDiffConfig: { threshold: 0.1 }, // how far apart two colors are before a pixel differs
});
```

```txt
error: expect(received).toMatchImageSnapshot(options)

Expected image to match or be a close match to snapshot but was 2% different from snapshot (18432 differing pixels).
See diff for details: /app/__image_snapshots__/__diff_output__/page-test-ts-the-home-page-1-snap-diff.png
```

The options, the comparison, the names of the files and the two failure messages are those of
jest-image-snapshot, so a project that moves from Jest keeps its `__image_snapshots__`
directories as they are, and a snapshot passes or fails in Bun as it does there.

- The image is the bytes of an image file in a `Buffer`, a typed array, a `DataView`, an
  `ArrayBuffer` or a `Blob`, which is what `view.screenshot()` returns. It goes through the
  decoders of `Bun.Image`: PNG, JPEG, WebP, GIF and BMP everywhere, and HEIC, AVIF and TIFF where
  the system decodes them. A `Blob` that is a file (`Bun.file()`) is refused with a message that
  says to pass `await file.bytes()`: a matcher does not wait for a read.
- The snapshot is `__image_snapshots__/<name>.png` beside the test file. The name is
  `kebabCase("<test file>-<test name>-<count>")` and `-snap`:
  `page-test-ts-the-home-page-1-snap.png`. The count is the number of the snapshot in its test,
  and text snapshots count too, as in jest-image-snapshot, which takes the count from Jest's
  snapshot state.
- If the snapshot is not there, the matcher writes it and passes. A PNG is written byte for
  byte. An image of another format is written as a PNG of its pixels, with its color profile. In
  CI nothing is written and the test fails with the message that `toMatchSnapshot()` has for
  that. `--update-snapshots` writes the file in CI too.
- If it is there, both images are decoded to RGBA and compared pixel by pixel, the way
  pixelmatch 5.3 does it: the difference of two colors in YIQ, a `threshold` from 0 to 1 on it
  (`0.01` by default, as in jest-image-snapshot), and a test for anti-aliasing, so that an edge
  that is smoothed another way does not count. `customDiffConfig.includeAA` counts it.
- The test fails when more pixels differ than `failureThreshold` allows: a number of pixels, or
  a share of them from 0 to 1 with `failureThresholdType: "percent"`. The default is 0.
- An image of another size than the snapshot fails with
  `Expected image to be the same size as the snapshot (8x8), but was different (8x10).` With
  `allowSizeMismatch` both are put on a canvas that holds both and compared there.
- A failure writes `__image_snapshots__/__diff_output__/<name>-diff.png`: the snapshot, the
  picture of the difference and the received image side by side, or one above the other with
  `diffDirection: "vertical"`, or the difference alone with `onlyDiff`. In the difference a pixel
  that differs is red, one that differs as anti-aliasing does is yellow, and the rest is the
  image in pale gray. `storeReceivedOnFailure` also writes the received image, to
  `__received_output__/<name>-received.png`. The next comparison of that snapshot removes both
  files first.
- `--update-snapshots` writes the snapshot again when the image fails, and leaves it when the
  image passes within the thresholds. `updatePassedSnapshot` writes it then too. This is what
  jest-image-snapshot does, so that an update does not touch every PNG of a repository.
- `customSnapshotIdentifier` names the file, and a `/` in it makes directories. It can be a
  function of `{ testPath, currentTestName, counter, defaultIdentifier }`. If the function
  returns nothing, the name is `defaultIdentifier`, which has no `-snap`, as in the package.
  `customSnapshotsDir`, `customDiffDir`, `customReceivedDir` and `customReceivedPostfix` say
  where the files go. A relative directory is relative to the working directory and not to the
  test file, because jest-image-snapshot gives it to `path.join()`.
- The image counts among the snapshots of the run: `snapshots: 2 passed, 1 added, 1 failed`.
- In concurrent tests it works through the `expect` of the test context, like every snapshot
  matcher, and each test has its own count. With the global `expect` it throws what
  `toMatchSnapshot()` throws there. `.not` is refused. `.resolves` works.
- `comparisonMethod: "ssim"` and a `blur` above 0 fail the test with a message. They change
  what a difference is, and Bun has neither. `dumpDiffToConsole`, `dumpInlineDiffToConsole`,
  `noColors`, `runInProcess`, `maxChildProcessBufferSizeInBytes` and `runtimeHooksPath` are
  ignored: a test that has them runs.
- The `expect.extend({ toMatchImageSnapshot })` of the package has to go from a setup file. A
  matcher that `expect.extend()` adds replaces the built-in one, and the one of the package
  still throws. The docs say so, and what to do about `configureToMatchImageSnapshot()`.

How it is built.

- `src/runtime/test_runner/image_snapshot.rs` has what needs no JavaScript: the decode through
  `crate::image::codecs`, the comparison, the picture of the difference, the names and the
  files. Nothing is linked that was not there. The PNG encoder and the decoders are those of
  `Bun.Image`.
- The comparison is a port of pixelmatch 5.3.0, the version that jest-image-snapshot 6.4.0
  depends on: `colorDelta`, `antialiased`, `hasManySiblings` and the drawing. The arithmetic is
  `f64` in pixelmatch's order, so a color is at the threshold in Bun exactly when it is there.
- It runs twice at most. The first pass counts and draws nothing, and returns at once when the
  two buffers are equal, which is the usual case. Only an image that fails is compared again to
  draw the difference. An image of the size of its snapshot is compared where the decoder left
  it, without a copy.
- For two sizes, jest-image-snapshot copies each image to a canvas of the larger width and the
  larger height and paints the rest black at a quarter opacity. Its test for "the rest" is
  `x > width || y > height`, so the first column and the first row beside an image stay
  transparent. The number of pixels that differ follows from that, so `on_canvas` does the same.
- The name is a port of lodash's `kebabCase`, which jest-image-snapshot calls: `deburr` with its
  table for Latin-1 and Latin Extended-A (made from lodash by a script and checked against it),
  the apostrophes, and the alternatives of its word pattern, ordinals such as `21st` included.
  One thing differs, and the function says so: lodash makes a word of each emoji, and here an
  emoji that touches a letter is part of that word.
- `Snapshots::count_image` in `snapshot.rs` counts the image with the test's other snapshots and
  returns the test's name as Jest writes it. `name_of` is split for it: a key of Jest's `.snap`
  file has its line breaks escaped, and the name of a PNG starts from the name as it is written.
- `expect/to_match_image_snapshot.rs` is the matcher: the options, the bytes of the received
  value, the paths and the messages. It copies the bytes before it calls
  `customSnapshotIdentifier`, which is script and could change the buffer.
- The matcher is in `expect.bind.ts`, in the list of matchers in
  `src/codegen/builtins/host/modules.builtins.ts` and in the table of `docs/test/writing-tests.mdx`.
- `LICENSE.md` names pixelmatch (ISC), jest-image-snapshot (Apache 2.0) and lodash (MIT).
- `pixelmatch` 5.3.0 is now a dependency of `test/package.json`. It was in `test/bun.lock`
  already, through `jimp`, so the lockfile gains one line.

What was checked.

- Nine tests in `test/js/bun/test/snapshot-tests/snapshots/snapshot.test.ts`, each a `bun test`
  run or several in a temporary directory, with PNG files that the test makes and reads with
  `node:zlib`: write, pass, fail with the picture, update; the thresholds, anti-aliasing and two
  sizes; 150 generated pairs of images compared with the real pixelmatch, the count and every
  pixel of the picture; where the files go for each option; the names of twelve tests compared
  with lodash; the forms and formats of the input; concurrent tests; what is refused; CI. They
  fail on Bun 1.4.3 with `toMatchImageSnapshot is not a function`. The file passes on the debug
  build (191 pass, 1 skip) with `FORCE_COLOR=1`. Without it the older test `error snapshots`
  fails: its inline snapshot has ANSI colors in it. The nine pass on the release build too.
- Against the packages themselves, on generated input and on the release build, outside the test
  suite. 5,000 pairs of images against pixelmatch 5.3.0, 2,053 of which differ: no difference in
  a count or in a pixel of a picture. 15,000 test names against `kebabCase` of lodash 4.17.21,
  name by name: letters, digits, punctuation, line breaks, ordinals, apostrophes, accented
  Latin, Cyrillic, Japanese, Chinese, and emoji between spaces, and no difference. 1,400 more
  names have every code point from U+00A0 to U+017F in six places each, and none differs. 5,000
  comparisons against `diffImageToSnapshot` of jest-image-snapshot 6.4.0, 2,445 of them of two
  sizes, with every option that both have: the same verdict, the same line of the message down
  to the digits of the percentage, the same pixels in the composed picture and the same received
  file.
- A test with a real `Bun.WebView` (Chrome on this machine) wrote its snapshot, passed the
  second time, and failed with a picture when the page changed its color.
- `cargo check --workspace` for `x86_64-unknown-linux-gnu`, `x86_64-pc-windows-msvc`,
  `aarch64-apple-darwin` and `x86_64-unknown-freebsd`, `cargo clippy --workspace --no-deps` and
  `cargo fmt --all --check` pass. clippy found one thing in the new code, `chunks_exact_mut(4)`.
  The source lints pass on the release build (223). On the debug build two of them run into their
  5 second limit, as before. The bun-types test passes (30), with `AOT_ENGINE_DIRECTORY` set to
  the engine of the build cache, as before.

What it costs, measured on two release builds from one directory and one toolchain (linux x64,
ThinLTO): the commit before this one and this one.

- The stripped executable is 157,546,312 and 157,570,888 bytes, 24,576 more. `size` has 26,996
  more bytes of text (157,351,096 and 157,378,092) and the same data and bss.
- A process that does not run tests makes nothing new. The static table of `Expect.prototype`
  has one more entry, which becomes a property when `bun test` first makes the prototype.
- No other matcher does more work. `Snapshots::name_of` is `name_as_written` followed by the
  escape of line breaks that it had inside, for the same callers.
- A comparison, on a screenshot of a page of text from Chrome, 1280 by 633 pixels and 307 KB as
  a PNG: 3.5 ms when it is the snapshot (two decodes and one comparison of the bytes), 5.9 ms
  when it differs and is within the threshold (the pixels are compared), and 38 ms when it fails
  (the picture of the difference is drawn, composed with the other two, encoded and written).

Not in this commit.

- The `"ssim"` comparison and `blur`.
- A report of snapshot files that no test asked for. jest-image-snapshot has a reporter for
  that, and `bun test` removes obsolete entries only from `.snap` files.
- Options for every test of a project, which `configureToMatchImageSnapshot()` gives. A
  `bunfig.toml` section could hold them.
- A `Blob` that is a file. The matcher would have to return a promise for it, as
  `toMatchFileSnapshot()` does.

The rebase of the day.

- Upstream moved by 11 commits, to dac8e3b0f4b. 82 patches went onto it. 13 of them stopped the
  rebase, and one more was dropped.
- Dropped: the built-in channels of `node:diagnostics_channel` (2026-11-14). oven-sh/bun#49415
  brings the module to Node.js 26.12.1 and is a superset of the patch: the same
  `http.server.*`, `net.*`, `child_process` and `worker_threads` events,
  `TracingChannel#hasSubscribers`, a subscription that holds its channel, and the same test
  files of Node.js. The patch conflicted with it in twelve files.
- oven-sh/bun#49315 rewrites the POSIX `CopyFile` of `Bun.write(file, file)` as one function
  with one copy loop. The `append` option (2026-08-29) is ported onto it: the field and the
  parameter, `open_destination_flags(append)`, no `clonefile` and no `fallocate` for an append,
  and the capped read and write loop in `copy_opened` before the kernel copies are tried.
  `note_written` is `pub(super)` now, as upstream made it, and keeps the patch's `is_whole`. The
  Windows half merged by itself. `bun-write.test.js` (122) and `filesink.test.ts` (94) pass.
- oven-sh/bun#49207 changes how the Redis commands read their arguments. `redis.multi()`
  (2026-10-20) makes `send` return a `JsResult`, so the two functions that conflicted are
  upstream's, without the `Ok()` around the call. The five `multi()` cases that need no server
  pass. The others need the `redis_unified` service of the test harness, which this machine
  does not have.
- oven-sh/bun#49415 adds a task tag. Three shell patches change the number that
  `dispatch.rs` asserts for the tags (`wc`, the `for` loop, background commands), and git took
  upstream's 83 for the first of them without a conflict. The build failed at the assertion.
  Each of the three commits now has the number of its own tags: 84, 85 and 84.
- The same pull request takes version 53 of the transpiler cache. The entry of
  `import.meta.hot` (2026-11-05) is version 54 now.
- oven-sh/bun#49291 adds `Bun.diff` to the line of `docs/runtime/bun-apis.mdx` that three
  patches add to (`Bun.INI`, `Bun.CSV`, `Bun.msgpack`). With all of them the line is wider than
  the table, so prettier pads every row again, in the `Bun.msgpack` commit and in the three
  after it that touch the table.
- Both sides kept, in lines that are next to each other: a module in `src/runtime/api.rs`
  (`Bun.CSV`), an import in `ConsoleObject.rs` (`%c`), a row of `docs/compiler/compatibility.mdx`
  (the `bytes` loader), tests at the end of `scan.test.ts`, `rm.test.ts`,
  `bun-build-api.test.ts` and the Redis type fixture, and `names_two_files` beside
  `reject_empty_path` in the shell (oven-sh/bun#49451).
- oven-sh/bun#49474 raises the versions in `bench/package.json`. The `change-case` line of the
  case functions (2026-11-03) is added to upstream's list and lockfile.
- The hash at the head of `src/js/ahead-of-time/node/worker_threads.ts` is of the file as it
  is after the Web Locks patch (2026-09-21), on top of upstream's change to it.
- Run on the debug build after the rebase, before the feature: `bun-write` (122), `filesink`
  (94), the shell's `rm` (22) and `mv` (22), and `glob/scan` (223, and the one recursive scan of
  this checkout that runs into its 30 second limit on a debug build, as on earlier days). The
  fork's three workflows were green for the push of 2026-11-22.
- Only the tip of the stack was built, as before.

Files: `src/runtime/test_runner/image_snapshot.rs` (new),
`src/runtime/test_runner/expect/to_match_image_snapshot.rs` (new),
`src/runtime/test_runner/snapshot.rs` (`count_image`, `name_as_written`),
`src/runtime/test_runner/expect/snapshots.rs`, `src/runtime/test_runner/expect.rs`,
`src/runtime/test_runner/expect.bind.ts`, `src/runtime/test_runner/mod.rs`,
`src/codegen/builtins/host/modules.builtins.ts`, `packages/bun-types/test.d.ts`,
`docs/test/snapshots.mdx`, `docs/test/writing-tests.mdx`, `docs/runtime/webview.mdx`,
`LICENSE.md`, `test/js/bun/test/snapshot-tests/snapshots/snapshot.test.ts`,
`test/integration/bun-types/fixture/test.ts`, `test/package.json`, `test/bun.lock`.

### 2026-11-24: `bun pm ls --json`, the installed dependencies as a document with the shape of `pnpm ls --json`

`bun pm ls` prints a tree for people. A script that wants to know which version of a package is
installed, or a tool that draws the dependency graph, had to read `├── react@18.2.0` lines, or
parse `bun.lock` by itself. `npm ls --json` and `pnpm ls --json` exist for that. oven-sh/bun#8283
asks for the flag since January 2024 (12 thumbs up), and one comment there wants it to add Bun to
node-modules-inspector. Four pull requests wrote it and none was merged: oven-sh/bun#26223 and
oven-sh/bun#35251 by Md. Mohiuddin Khaled Maruf, and oven-sh/bun#22676 and oven-sh/bun#40045 by
robobun. The last one put `--json` on every `bun pm` command at once and was closed by the
inactivity sweep on 2026-11-21 without a review. On upstream `main` the flag is an error:
`--json is only supported by` and then `bun pm diff`, `bun pm licenses`, `bun pm pkg` and
`bun pm view`. Now `bun pm ls` and `bun list` take it:

```sh
bun pm ls --json                 # the direct dependencies
bun pm ls --json --all           # and what each of them depends on
bun pm ls --json ms              # what leads to a package that is installed as "ms"
bun pm ls --json --production    # without devDependencies
bun list -g --json               # the global packages

bun pm ls --json | jq -r '.[0].dependencies.react.version'
```

```json
[
  {
    "name": "my-app",
    "version": "1.0.0",
    "path": "/path/to/project",
    "private": true,
    "dependencies": {
      "debug": {
        "from": "debug",
        "version": "4.3.4",
        "resolved": "https://registry.npmjs.org/debug/-/debug-4.3.4.tgz",
        "path": "/path/to/project/node_modules/debug",
        "dependencies": {
          "ms": {
            "from": "ms",
            "version": "2.1.2",
            "resolved": "https://registry.npmjs.org/ms/-/ms-2.1.2.tgz",
            "path": "/path/to/project/node_modules/ms"
          },
          "supports-color": {
            "from": "supports-color",
            "version": "8.1.1",
            "resolved": "https://registry.npmjs.org/supports-color/-/supports-color-8.1.1.tgz",
            "path": "/path/to/project/node_modules/supports-color",
            "deduped": true,
            "dedupedDependenciesCount": 1
          }
        }
      }
    },
    "devDependencies": {
      "supports-color": {
        "from": "supports-color",
        "version": "8.1.1",
        "resolved": "https://registry.npmjs.org/supports-color/-/supports-color-8.1.1.tgz",
        "path": "/path/to/project/node_modules/supports-color",
        "dependencies": {
          "has-flag": {
            "from": "has-flag",
            "version": "4.0.0",
            "resolved": "https://registry.npmjs.org/has-flag/-/has-flag-4.0.0.tgz",
            "path": "/path/to/project/node_modules/has-flag"
          }
        }
      }
    }
  }
]
```

The document has the shape of pnpm's, so that a tool which reads `pnpm ls --json` can read it. It
was compared with pnpm 10.34.9 on the same `package.json` files, see below.

- It is an array with the root package in it: `name` and `version` from its `package.json` (left
  out when the file has none), `path`, `private`, and then its dependencies under the section of
  `package.json` that has them. A section that lists nothing is left out. pnpm has
  `dependencies`, `devDependencies` and `optionalDependencies`. Two more are Bun's:
  `peerDependencies`, which pnpm lists among `dependencies`, and `workspaces`, which has every
  workspace member, as the text list has. A dependency that two sections declare is in both.
- An entry has `from`, `version`, `resolved` and `path`, in this order. The key is the name that
  the package is installed under and `from` is the name of the package: `"my-ms": "npm:ms@2.1.2"`
  is `"my-ms": { "from": "ms" }`. `version` is what the text list prints after the `@`, with `/`
  in a path on every platform, and with the password of a URL taken out, as the text list does.
  `resolved` is the tarball of a package from a registry.
- `path` is the real path of a folder that has the package. It is the folder that the dependent
  loads: the nearest `node_modules` at or above the dependent that has the name, inside the
  project. So two copies of one version in two folders are told apart, and with the isolated
  linker the path is the one in the store. A folder counts only if its `package.json` has the
  name of the package, and for an npm package the version. If the dependent does not lead to
  one, the path is another folder where the text list found the package, or its folder in the
  store. If none of these has the package, the entry has no `path`. That is every entry when
  there is no `node_modules`. A bundled dependency is the folder inside its dependent, also when
  the tarball has another version in it than `bun.lock` resolved.
- Without `--all` the entries are the direct dependencies, chosen by the test of the text list.
  With `--all`, and with package names, an entry has `dependencies` too: the packages that
  `bun.lock` resolved for it. This is the dependency graph. The text list prints the tree of
  `node_modules` folders of the hoisted linker, under both linkers.
- With `--all` a dependency is listed if the text list of `--all` has that package under that
  name. A package that is not on disk is left out. The exception is a package on disk that
  nothing else on disk depends on, for example after its dependent was removed: what leads to it
  is listed, without a `path`, because the graph needs a place for it. So the entries that have a
  `path` are the packages of the text list, and after `bun install --production` the document
  has no devDependencies in it.
- A package that is in the document more than once has its dependencies once, where it is
  nearest to the root. Its other entries have `"deduped": true` and `dedupedDependenciesCount`,
  the number of entries below the one that has the dependencies. These are pnpm's two keys, and
  they end a cycle too. So the document has one entry for each dependency of each package: 1,499
  entries for a project with 559 packages.
- With package names, the document keeps the entries that lead to a package that is on disk
  under one of the names, which is what `pnpm ls <name> --depth Infinity` keeps. With
  `--depth=0` the names select among the direct dependencies. A name that nothing matches is the
  error of the text list on stderr and exit code 1, after a document with the root package alone.
- `--trusted` adds `"trusted": true` to each trusted entry that is on disk. With `--all` the
  entries that lead to one are in the document too, and the key tells them apart.
- `--production`, `--omit`, `--depth=0` and `-g` do what they do for the text list. Another
  `--depth` is refused, as it is there. `bun pm ls -g --json` before any global install is the
  root package alone.
- stdout has the document and nothing else. It is the text that `JSON.stringify(document, null, 2)`
  gives, with a line break at the end.

What the earlier pull requests decided, and what is different here. The shape is the one of
oven-sh/bun#35251, whose author is a co-author of this commit: the document of pnpm, grouped by
section. oven-sh/bun#40045 took it and then refused `--all` with `--json`. Its
list for `--all` came from the hoisted tree, whose folders do not exist under the isolated linker,
and a flat list has no edges that a tool can follow. Here `--all` is the graph, with a `path` that
is looked up on disk and checked, so it is one document under both linkers. Entries also have
`resolved` now, package names work, and a section without entries is left out, as pnpm does.

Where the document is not pnpm's, for the same project.

- A peer dependency of the root is under `peerDependencies` and not under `dependencies`, and
  there is a `workspaces` section. pnpm lists a workspace member that the root depends on as
  `link:packages/a`, and the other members only with `-r`.
- pnpm expands a repeated package where a depth-first walk reaches it first. Here it is the entry
  nearest to the root, so a direct dependency has its dependencies in its own entry unless
  another direct dependency has them. The counts differ with that: `express > body-parser` says
  65 in pnpm's document and 17 here, and both documents have 127 entries.
- For a tarball, a folder and a git dependency `version` is what the text list prints (the URL,
  the path, `github:owner/repo#commit`), and there is no `resolved`. pnpm has the version of the
  manifest there.
- A name selects by the name that a package is installed under, as in the text list. pnpm also
  matches the name of the package behind an alias.
- Without a lockfile the command fails as the text list does. pnpm prints the root package.

How it is built.

- `src/runtime/cli/pm_ls_json.rs` is new and has all of it. The `ls` branch of
  `package_manager_command.rs` gives it what it has already computed for the text list: the
  packages that `--production` and `--omit` leave, the closure that says whether a row of a
  `node_modules` folder is installed, and the closure for names and `--trusted`. The end of the
  branch, the error for names that match nothing, is now the function `exit_listed`, and both
  lists call it.
- `Listing::rows` has the rows of `buffers.dependencies` that are listed for each package, by
  name, and for the root by section first. Without `--all` only the root has rows, and they pass
  the test of the text list: enabled by the flags, and linked into the root's `node_modules`.
  With `--all` it takes the rows of every package that the root reaches in `bun.lock`.
- `Listing::on_disk` walks the hoisted tree with the loop and the test of the text list, and
  keeps what passes as pairs of a package and the name that it is installed under. A row is on
  disk if its pair is. A package that is on disk as `my-ms` is not on disk as `ms`.
- `OnDisk::reached` has the pairs that rows on disk lead to from the root. A row on disk whose
  pair is not among them is stranded. `leading_to` marks the packages that have such a row below
  them, by a walk up the reversed edges, and `retain` then keeps the rows that are on disk and
  the rows that lead to a stranded one. The same two functions run once more for names and
  `--trusted`. The root is below no package, so a workspace member that depends on the root does
  not lead to everything.
- `Nesting::of` decides where a package is expanded. It walks breadth first from the root, so the
  first row that reaches a package is one nearest to the root. Then it counts the entries below
  each package from the last one reached to the first, which is the number that the other entries
  of the package print.
- `Document::entries` writes a section with a list of open objects instead of recursion, so a
  long chain of dependencies cannot use up the stack. Strings go through
  `bun_core::printer::json_stringify`, which writes what JavaScript writes.
- `Paths::of` finds the folder. `Paths::loaded` looks for the name as Node.js does, from the
  folder of the dependent up to the root of the project, and for a dependent outside of the
  project (the global store) only in the `node_modules` beside it. It asks once for each
  directory whether it has a `node_modules`. `Paths::anywhere` is the second try: every place
  where the tree has the package, then the store. `Paths::holds` reads the `package.json` of a
  folder once, with `read_package_info` of `bun pm licenses`, which is `pub(crate)` now. A path
  is made real with one `open` and one read of the path of the descriptor, and with `realpath()`
  if that fails for another reason than a missing folder. `realpath()` alone reads every
  component, which was 29,171 `readlink` calls for the 559 packages.
- The sections are `DependencyGroup`'s constants, and `DependencyGroup::prop_for_behavior` says
  which one a dependency of the root is in.
- `--json` is in the table of the flags that each `bun pm` subcommand takes, for `ls`. The line
  of the help text and of the zsh completion are added.

What two reviews of the diff found. The diff was read from four sides before the commit: the
graph code, the paths, the conventions of the repository, and the behaviour of the command. The
rework was then read again from two. What changed:

- `path` could be the folder of another version. The first version took the nearest folder with
  the name and did not look into it. With `node_modules/express/node_modules/debug` removed,
  `express > debug` was 2.6.9 with the path of `node_modules/debug`, which is 4.3.4. Now a folder
  counts only if its `package.json` is the one of the package. The same check drops the path of
  a stale folder: `bun.lock` says 6.0.0, the folder has 7.0.0.
- The walk up went past the project. A project that is itself inside a `node_modules` folder
  could get the path of a package beside it. Now the walk ends at the root of the project.
- With `--all`, a package on disk was lost when its only dependent was not. With
  `node_modules/express` removed, the text list had 67 packages and the document 41, and
  `bun pm ls send --json` failed where `bun pm ls send` found it. Now the dependent stays as an
  entry without a `path`.
- The first form of that rule kept every package that leads to something on disk. After an
  install without devDependencies the document then had `eslint`, `jest` and `webpack` in it,
  91 packages that are not installed, because their dependencies are shared with packages that
  are. A package with `"cpu": "none"` in `bun.lock` came back the same way. Now only a package
  that would have no place otherwise brings in what leads to it.
- "On disk" was a test of the package. A package that is there as `my-ms` made `debug > ms`
  listed after `node_modules/ms` was removed, and `bun pm ls ms --json` exited with 0 where the
  text list exits with 1. Now it is a test of the package and the name.
- A row that resolves to the root package made every package above it "lead" to whatever was
  selected. `bun pm ls debug --json` in a workspace whose member depends on the root had 7
  entries, and has 1 now.
- `--trusted --all` did not say which entries are trusted, because the entries that lead to
  them are listed too. Hence the `trusted` key.
- Without `--all`, `--production` left out a root peer dependency that the text list prints (an
  optional peer whose package a devDependency provides). The first version asked one more test
  than the text list. Now it is the same test.
- No `path` for: a `link:` dependency without its link in `node_modules`, a folder or git
  dependency whose `package.json` has no name, a bundled dependency whose tarball has another
  version, a folder that can be entered and not listed, and everything on a system without
  `/proc`. A dependency on the root package printed `deduped` with the count of the whole
  document. A workspace member got the path of an alias of the package that it loads. All fixed.
- The strings were escaped with `format_json_string_utf8`, which is not byte for byte what
  `JSON.stringify` writes for U+2028 and for control characters.
- The tests had no case where a package is not on disk, no package with two copies, and none
  where the checks of the rework decide the result. They have them now, and the global store.
- Not taken: to share the JSON writer of `bun pm sbom`. That file is a patch of this stack, and
  each patch has to apply to upstream alone. Not taken either: to decide "on disk" by the
  `package.json` of each folder and not by its name. The text list decides by the name, and the
  document lists what the text list has. Such an entry has no `path`.

Where the text list and the document still differ, as the second review measured on trees with
folders removed at random: with `--production` or `--omit`, the text list prints a folder whose
package another section still needs, also under a name that only the omitted section uses. The
document lists the dependencies of the sections that are left. `bun pm ls --production my-ms` is
a match for the text list and none for the document when `my-ms` is a devDependency and `ms` is
needed elsewhere.

What was checked.

- Tests in `test/cli/install/bun-pm.test.ts`, in the block for what is on disk, against the test
  registry. For the hoisted and the isolated linker: the direct dependencies by section with an
  alias, a peer, a workspace member and each flag; `--all` with a cycle, package names, a name
  that matches nothing, and `--trusted`. One version of a package in three folders, each the
  path of its own dependent; a bundled folder with another version in it; a copy that is removed,
  and then one that has another version. A package that is on disk under another name only. A
  dependent that is removed, and a name that matches only that dependent. No `node_modules`. The
  three cases that remove folders step by step (hoisted, isolated, isolated with the global
  store) now ask the same of `--json` at each step, and read the `package.json` at each `path`.
  `-g` before and after a global install. The table of refused flags and the help text are
  updated. The file passes on the debug build (200). The new cases fail on Bun 1.4.3, which
  prints the text list.
- Against pnpm 10.34.9, for a project with express 4.18.2 and body-parser 1.20.1:
  `--all --json` and `pnpm ls --json --depth Infinity` have 127 entries each, 22 of them deduped,
  27 packages expanded, and the same dependencies with the same `resolved` under each expanded
  package. `bun pm ls ms --json` and `pnpm ls ms --json --depth Infinity` have 13 entries each,
  with the same ones. For a project with an alias, a devDependency, an optional dependency and a
  peer, the two documents without `--all` differ in two places: the section of the peer, and the
  folder of the alias.
- Paths: each entry has a real path whose `package.json` has the name and the version of the
  entry. That holds for the 1,499 entries of a project with 559 packages (next, jest, webpack,
  eslint, @aws-sdk/client-s3) under both linkers, for the 2,238 entries of a copy of this
  repository's own `test/` install (1,182 packages, isolated), for a hoisted project with a
  workspace and three versions of `ms` in eight folders, and for tarball, folder, `link:` and
  GitHub dependencies.
- The text list and the document have the same packages: for fifteen states of seven projects,
  eight of them with folders removed or never installed, and three sets of flags each, the
  packages of `bun pm ls --all` are the entries of `--all --json` that have a `path`.
- Random graphs: 600 generated lockfiles with cycles, dependencies on itself, aliases, two
  versions, workspaces and all sections, 8,664 runs with `--all`, `--omit`, names and
  `--depth=0`, against a model of the rules that was written apart from the code. No document,
  order of keys, JSON text or exit code differs. The same lockfiles with a hoisted `node_modules`
  made for them, and folders removed at random: the text list and the document differ only as
  said above for `--production` and `--omit`. Both generators are from the reviews.
- `cargo check -p bun_runtime` for `x86_64-pc-windows-msvc`, `aarch64-apple-darwin` and
  `x86_64-unknown-freebsd`, `cargo clippy -p bun_runtime --no-deps` and `cargo fmt --all --check`
  pass. The source lints pass on the release build (224). On the debug build two of them run
  into their 5 second limit, as before. The tests of `bun pm licenses` pass (85).
- Not run: Windows and macOS. The paths there come from the same calls, `Dir::open` and
  `get_fd_path`.

What it costs.

- Without `--json`: the `ls` branch asks `json_output` once. Nothing else runs.
- The size of a release build was not measured. No release build was made today.
- With `--json`, counted with `qemu-x86_64 -strace` on the debug build, for the project with 559
  packages under the isolated linker: `bun pm ls` is 1,442 system calls and `bun pm ls --json` is
  903, because it does not count the installed packages for the header. `bun pm ls --all` is
  4,466 and `bun pm ls --all --json` is 10,277: 2,089 `open`, 2,064 `readlink` of a descriptor,
  1,152 `read` for about 560 `package.json` files, and 1,455 `stat` where the text list has 600.
  It takes 0.38 s on the debug build, and the text list 0.19 s. The document is 619 KB. For the
  1,182 packages of this repository's `test/` install it is 0.70 s and 0.27 s.

Not in this commit.

- A `--depth` other than 0, which the text list refuses too.
- `resolved`, and the version of the manifest, for tarball and git dependencies.
- One element of the array for each workspace member (pnpm's `-r`), `--long` and `--parseable`.
- A name that matches the package behind an alias.
- `--json` for `bun why` and for the other `bun pm` commands of oven-sh/bun#40045.

The rebase of the day.

- Upstream moved by 16 commits, to bd92f9bef31. 83 patches went onto it. 5 of them stopped the
  rebase, and none was dropped.
- oven-sh/bun#49316 fixes `Bun.write` to a descriptor that was opened with `O_APPEND`: no
  `fallocate` there. The `append` option (2026-08-29) has `!self.append` in front of that test,
  so both are in `write_file.rs`. `bun-write.test.js` passes (128).
- oven-sh/bun#49442 ports the WebSocket server to Rust and changes the lines of `reload` in
  `server_body.rs` that take the new WebSocket handlers. The `compress` block of response
  compression (2026-09-04) stays in front of them. `bun-serve-compress.test.ts` passes (22).
- oven-sh/bun#49210, oven-sh/bun#49526 and oven-sh/bun#49533 change the Redis client.
  `redis.multi()` (2026-10-20) met them in five places. Git stopped at the imports, which take
  both sides, and at `Client::goes_now`, which now asks `is_connected()`: that is what
  `is_ready()` was before upstream made the SELECT of the handshake a step of `Opening`. The
  build failed at `Client::is_active()`, which is gone. The patch used it in
  `JSValkeyClient::send` to ask for a transaction only when no connection was in sight. `send`
  now asks `is_transaction` first and calls `ensure_dialing` for every command, as upstream
  does. The unit tests failed at `has_pending_commands`, which is `has_commands` now. One case
  of the test file failed: it awaited `connect()` before a transaction, to see that nothing is
  written ahead of the reply to SELECT. `connect()` now settles with that reply, so the case
  sends the transaction without the wait. Passing now: the unit tests of `bun_valkey` (52),
  `connection-failures.test.ts` (154), the five `multi()` cases of `valkey.test.ts` that need no
  server, and a run of `multi()` by hand against the Redis of this machine. The other cases need
  the `redis_unified` service, which this machine does not have.
- oven-sh/bun#49358 gives temporary files an owner, and `_exec` of `bun upgrade` returns the exit
  code. `bun upgrade <version>` (2026-11-19) keeps its `release` parameter and its two error
  texts inside upstream's new shape. `bun-upgrade.test.ts` passes (50).
- `Cargo.toml` has the profile of `bun_blake3` (2026-11-18) beside upstream's new one for
  `bun_websocket`.
- Also run on the debug build after the rebase: the shell's `mv` (22), `perf_hooks` (29),
  `jsr` (92), `proxy` (148), `run-eval` (82) and `node:sea` (4). The fork's three workflows were
  green for the push of 2026-11-23.
- Only the tip of the stack was built, as before.

Files: `src/runtime/cli/pm_ls_json.rs` (new), `src/runtime/cli/package_manager_command.rs` (the
`--json` branch of `ls`, `exit_listed`), `src/runtime/cli/mod.rs`,
`src/runtime/cli/pm_licenses_command.rs` (`read_package_info` is `pub(crate)`),
`src/install/PackageManager/CommandLineArguments.rs` (the flag table),
`src/install/PackageManager.rs` (help), `completions/bun.zsh`, `docs/pm/cli/pm.mdx`,
`test/cli/install/bun-pm.test.ts`.

### 2026-11-25: `bunx --no-cache`, the package resolved again now and not once a day

`bunx my-cli` runs the copy that an earlier `bunx` installed, for a day. Someone who has just
published a version of a tool, or who runs a tool from a GitHub branch, gets the copy from this
morning. oven-sh/bun#12245 asks for a `--no-cache` flag since June 2024 (16 thumbs up), and a
member of the Bun team answered there that "a temporary no-cache flag" should exist.
oven-sh/bun#27379 asks the same for `bunx github:user/repo#HEAD`. The flag was already accepted:
`bunx` skipped it as the negation of npm's `cache` option, with a `true` or `false` behind it. So
`bunx --no-cache my-cli` ran without an error, and ran the old copy. Only `my-cli@latest` asked
the registry on every run, and only for the package itself. For a range (`my-cli@^2`), for a
GitHub repository and for the dependencies there was `bun pm cache rm`, which clears everything.
Now the flag does what it says, and `bun create` passes it on.

```sh
bunx --no-cache my-cli                 # what the registry has now
bunx --no-cache my-cli@^2              # the newest 2.x
bunx --no-cache github:my-org/my-cli   # the branch as it is now
bun create --no-cache my-template      # the same for create-my-template
```

- It resolves the package and its dependencies again, for a name, a dist-tag, a range, a GitHub
  repository and a tarball URL, also one whose bytes changed and whose version did not. It
  installs what changed. The tree is the one that a run without the flag uses, so the next
  `bunx my-cli` runs the new copy and asks nothing.
- When nothing was published, the run asks for the manifests (two requests for a tool with one
  dependency) and links nothing again.
- If the registry cannot be reached, it exits with 1 and does not run the copy it has. A 503 is
  tried six times, as for a first install. The tree is left as it was for the runs that may use
  it.
- It does not change where `bunx` looks first. A package that the project has installed still
  runs, and so does a command of that name on `PATH`. `bunx --no-cache my-cli@latest` skips
  both, as a version always did.
- It goes before the package name. After the name it is a flag of the tool, as before.
- `--no-cache=true` and `--no-cache true` are the flag too, because npm spells it so and `bunx`
  swallowed those forms before. `--no-cache=false` and `--no-cache false` are still skipped with
  their value.
- With `--no-install`, in any of its seven spellings and in either order, it is an error before
  anything runs: `--no-cache may install the package, which --no-install forbids`.
- In `BUN_OPTIONS` it is the flag for every `bunx` and for `bun create`. There it gives way to a
  `--no-install` on the same run, so `npx --no-install commitlint` in a git hook keeps working
  for someone who exported `BUN_OPTIONS=--no-cache`. A flag in `BUN_OPTIONS` does not take the
  first word of the command line for its value.
- `bun create --no-cache <template>`, `--no-cache=true`, `bun c` and `bun --no-cache create`
  pass it to the `bunx create-<template>` that they run. `npx --no-cache` in a package.json
  script gets it through `bun run`.

How it is built.

- `bunx`'s own options have `no_cache`, set by one arm of `Options::parse` in
  `src/runtime/cli/bunx_command.rs`. The arm is in front of the guard that skips what
  `BUN_OPTIONS` has and `bunx` does not know. A word behind the flag counts as its value only if
  it comes from the same place as the flag (the command line or `BUN_OPTIONS`). The check
  against `--no-install` is behind the loop, so the order of the two does not matter.
- `look_for_existing_bin` is the switch that already kept a dist-tag run from running the tree
  unasked. The flag is one more term of it, and the five places that read it do the rest: the
  tree is not looked at before the lock, a tree without a bin is installed, the tree is not run
  under the lock, `bun add` is told that there is no copy to fall back on (so it tries again
  after a 503), and a registry that cannot be reached is exit code 1.
- `refresh` is new and is true for a day-old tree and for the flag. It is read in three places:
  the tree's `bun.lock` is removed, because it would pin the version inside a range, the commit
  of a GitHub repository and every dependency; `bun add` gets `--no-cache`, also for a tree that
  is not there yet; and the third place is the age of the tree, below.
- A fresh tree that has its bin gets no `--force`. `--force` links every package again, also
  when nothing moved, and it does so under a tool that an earlier run started from the same
  tree. Two runs with the flag at the same time are what a status line or an editor does.
- The day that a tree is good for starts again only after a refresh that resolved every
  dependency and linked every package again. A run with the flag on a fresh tree gives
  `package.json` its old time back, as a dist-tag run does. So the refresh with `--force` comes
  when it was due.
- `bun_create` in `src/runtime/cli/mod.rs` reads the flag in its scan of what is in front of the
  template and pushes it into the arguments for `bunx`, beside `--bun`.
- Nothing changes in `bun add` and there is no new environment variable.

What the design review decided, before the code. Six designs were compared: the flag at
`bunx`'s switch (this one), a refresh that the `bun add` child decides, one enum for the whole
decision of `BunxCommand::exec`, the smallest patch at the arm that skips flags, no change, and
npx's default of asking on every run.

- Only `BunxCommand::exec` can stop the reuse. A fresh tree spawns no `bun add`, so the child
  cannot act.
- The default of once a day stays. Asking on every run was measured at about 964 more system
  calls and one more process for each warm `bunx <name>`, and it would not make the flag act.
- The smallest patch leaves `bun create`, `--no-cache=true` and `BUN_OPTIONS` ignored and turns
  `--no-cache false` on.
- The first draft of this commit treated a fresh tree as a day-old one, which adds `--force`.
  When nothing was published, that replaces every package folder on each run (21 of 21 in the
  measurement below), and in the review's model of four runs at once 5 of 20 tools failed with
  `MODULE_NOT_FOUND`. So `--force` stays tied to a tree that has no usable install.
- Only `--no-cache`. `--force`, `-f`, `--prefer-online` and `--ignore-existing` stay skipped
  flags. npm's `--force` has no cache meaning, and `--force true` has to keep working.
- One thing is not as the review picked it: it made `BUN_OPTIONS=--no-cache` with a typed
  `--no-install` the error. That turns a hook that works today into a failure for a flag the
  user did not type on that line, so here the typed flag wins.

What the review of the diff found. Five readers took one side each (the parser, the reuse logic,
`bun create` and the docs, the tests, the conventions of the repository), and each concern went
to one more reader whose job was to refute it. Of 24 concerns 18 held and 6 held in part.

- `--no-cache=true true a` dropped the `true` and ran `a`. The arm looked at the next word for
  both spellings. Now only the bare spelling has a value behind it.
- `BUN_OPTIONS=--no-cache bunx true a` did the same, and a typed package named `false` switched
  the exported flag off, because the `bunx` executable has no `x` between `BUN_OPTIONS` and the
  command line. Hence the rule that the value comes from where the flag comes from.
- The run with the flag started the day again without `--force`. A tree with a missing file
  stayed broken, and each run with the flag moved its repair another day away. Now the old time
  is kept.
- The one-line descriptions said "install again". When nothing was published nothing is
  installed, so they say "resolve again, and install what changed". The error message changed
  with them.
- The docs named only the project as what still runs first. A command on `PATH` does too.
- No test failed when `bunx` stopped passing `--no-cache` to `bun add` for the flag. The cases
  used a second registry for "after the publish", and the manifest cache is kept per registry.
  They use one registry now and move its tags.
- Added: a tarball URL, a command on `PATH`, the flag twice, a typed flag with `--no-install`
  in `BUN_OPTIONS`, and the two cases for a package named `true`. The case for runs at the same
  time was skipped on Windows without a reason, and is not skipped now.
- The table in `create.mdx` did not pass the formatter.
- Not taken: `--no-cache=false` as a way to take the flag back. No other flag of `bunx` has
  that, and `bun add --no-cache=false` is an error.

Known, and not solved here. A run with the flag removes `bun.lock` and links only what changed.
`bun add` then keeps a nested copy that the new layout no longer has: with `a` depending on
`c@^1`, a tool that moves from `c@^2` to `c@^1` gets `c` 1.1.0 at the top and leaves
`a/node_modules/c` 1.0.0 in place, which `a` keeps loading. Every range is still satisfied, and
the refresh with `--force` removes the copy within a day. `--force` on every run with the flag
would remove it at once, at the price named above. The cause is in `bun install`: the same steps
with a project, a deleted `bun.lock` and `bun install` leave the same copy, on the build of this
stack (whose installer is upstream's) and on Bun 1.4.3, and `bun prune --check` reports it. It
was handed off to upstream's queue with that repro.

What was checked.

- Tests: 41 cases in a `--no-cache` block of `test/cli/install/bunx.test.ts`, in the part about
  the cached tree, on the file's own registry and sandbox helpers. On the debug build the file
  passes (289, and 2 skipped). On the build of the stack without this commit 35 of the 41 fail,
  and the two `--help` cases with them. Six pass on both, and each of them is a limit of the
  new arm: the two `false` forms, the word behind `--no-cache=true`, the word behind a flag in
  `BUN_OPTIONS`, a command on `PATH`, and an unfinished tree with a 503. On Bun 1.4.3 37 of the
  41 fail.
- What a run without the flag pays, counted with `qemu-x86_64 -strace` on the debug builds
  with and without the commit, five warm runs of `bunx tool` each, in turn: 711, 713, 713, 713
  and 713 system calls without it, 712, 713, 713, 713 and 713 with it. What differs between two
  runs differs inside one build too (`pidfd_open` or `wait4` for the exit of the tool). No
  `flock`, no `connect`, one `vfork`, 28 `newfstatat` and 27 `openat` in both. `size_of` of
  `bunx`'s `Options` is 152 bytes before and after (gdb).
- What a run with the flag does, read from the test registry: 2 requests and 0 of 2 packages
  linked again when nothing was published, 4 requests after a publish of the tool and of its
  dependency, 6 attempts and exit code 1 for a 503, and 0 requests for the run without the flag
  that follows. Four runs with the flag at once: 8 requests, four times exit code 0, nothing
  linked again.
- What leaving out `--force` saves, for a tree of 21 packages with nothing published, counted
  on the `bun add` child: 0 `linkat`, 1 `unlinkat` and 2 `renameat`, and no folder replaced.
  With `--force`: 22, 56 and 22, and 21 of 21 folders replaced.
- `test/cli/bun.test.ts`, `test/aot/shell-completions-list-flags.test.ts`, `bun-create.test.ts`,
  `bunx-concurrent.test.ts` and `bunx-directories-bin.test.ts` pass (212).
  `cargo fmt --all --check` passes, and prettier passes on the changed files. The source lints
  pass on the release binary (224). On the debug build two of them run into their five seconds,
  as before.
- Not run: Windows and macOS. The changed lines have no line for one platform. Two of the new
  cases are not for Windows, because they reach Bun through a symlink. The size and the
  instruction count of a release build were not measured: no release build was made today.
  `completions/bun-cli.json` was edited by hand.

What it costs.

- Without the flag: two more tests of a boolean in `bunx`, and nothing else.
- With the flag: one `bun add` process and the manifest requests on every run.
- Someone who has `--no-cache` in `BUN_OPTIONS` for `bun install` now has it for every `bunx`
  and `bun create` too. Those runs need the registry where they used the copy.
- A line with a typed `--no-cache` and `--no-install` exits with 1 where it ran the copy.

Not in this commit.

- A way to clean only `bunx`'s trees, the other half of oven-sh/bun#12245.
- The templates of `bun create` that do not go through `bunx` (a GitHub repository, a local
  folder, a `.jsx` file). They skip the flag, as before.
- A failed refresh leaves the tree without `bun.lock`, with or without the flag. The tree still
  runs.
- A way to switch off a `--no-cache` from `BUN_OPTIONS` for one `bun create`. `BUN_OPTIONS=`
  in front of the command does it.

The rebase of the day.

- Upstream moved by 14 commits, to 0966e99d8f3. 84 patches went onto it. 4 of them stopped the
  rebase, and none was dropped.
- oven-sh/bun#49499, oven-sh/bun#49527, oven-sh/bun#49529, oven-sh/bun#49548 and
  oven-sh/bun#49577 change the Redis client: a command takes `{ buffer: true }`, a raw `MULTI`
  and `EXEC` are followed, and a reconnect returns to the database that the client selected.
  `redis.multi()` (2026-10-20) met them in six files.
  - Upstream's `Expect` has `Database`, `Multi` and `Exec` now, and the patch's `Transaction`
    is beside them. Upstream has an `Event::Executed` of its own, for a raw `send("EXEC")`. The
    event of the patch is `Event::Transacted`.
  - `Event::Resolved` has `reply` where it had `as_buffer`. The replies of a transaction are
    converted with upstream's `reply_to_js`. A reply whose keys are not text is the error object
    in its place in the array, as for a raw `EXEC`.
  - New in the patch: a `SELECT` in a transaction is remembered. Without that, the rule of
    oven-sh/bun#49548 would not hold for `redis.multi().select(2).exec()`. `Transaction` keeps
    where each `SELECT` is, and the last one that `EXEC` answers with `OK` is the database of
    the next handshake. The unit test is
    `the_last_select_that_ran_is_the_database_of_the_next_handshake`.
  - The command methods are upstream's, with their new `reply`, without the `Ok()` around the
    call. The address of a transaction has upstream's new `origin`. The fixture of the types has
    both blocks.
  - Passing: the unit tests of `bun_valkey` (59), `connection-failures.test.ts` (169),
    `valkey.test.ts` (80), `valkey-gc.test.ts` (29) and `redis-client-types.test.ts` (8).
- oven-sh/bun#49518 renames `contains_newline_or_cr` in `credentials_jsc.rs`, beside the
  function that S3 metadata (2026-09-27) adds there. Both stay. `s3-metadata.test.ts` passes
  (38).
- oven-sh/bun#49528 adds `ERR_PATCH_DOES_NOT_APPLY` at the end of `ErrorCode.ts`, where
  `node:sea` (2026-10-17) adds its two codes. Upstream's is first. `sea.test.ts` passes (4).
- oven-sh/bun#49568 adds a test at the end of `test/bundler/cli.test.ts`, where `alias`
  (2026-10-21) adds its block. Both stay. The file passes (100).
- Also run on the debug build after the rebase: 48 more test files that the stack adds or
  changes, among them S3 copy and presigned POST, response compression, the proxy tests, SMTP,
  `run-eval`, in-source tests, the bundler API, `--hot`, `Bun.inspect`, `bun pm ls` and the
  shell builtins. 3,718 cases pass and none fails.
- `test/integration/bun-types` passes except
  `promises nothing that a schema of the bindgen breaks`, which needs the engine's generator
  folder of a WebKit checkout. This machine has none. The fork's three workflows were green for
  the push of 2026-11-24.
- Only the tip of the stack was built, as before.

Files: `src/runtime/cli/bunx_command.rs`, `src/runtime/cli/mod.rs` (the forward in `bun_create`,
two help texts), `docs/pm/bunx.mdx`, `docs/snippets/cli/bunx.mdx`,
`docs/runtime/templating/create.mdx`, `completions/bun.bash`, `completions/bun.fish`,
`completions/bun.zsh`, `completions/bun-cli.json`, `test/cli/install/bunx.test.ts`.

### 2026-11-26: `new Bun.Glob([...])`, one glob for a list of patterns

A `Glob` took one pattern. Code with a list of patterns (the `files` of a package, the `include`
of a tool, the arguments of a command) had two ways. It made a `Glob` for each pattern and put
the results in a `Set`. Or it joined the list into `{a,b}`, which scans nothing when a pattern
has a `/` in it (oven-sh/bun#32596) and needs an escape for each `,` and `}`. The server in
Bun's guide for TanStack Start, which is TanStack's template, does the second.
oven-sh/bun#9470 asks for a list since March 2024 (14 thumbs up). fast-glob, tinyglobby and
`fs.glob` of Node.js take one. Now the constructor takes an array.

```ts
import { Glob } from "bun";

const glob = new Glob(["src/**/*.ts", "package.json", "!**/*.test.ts"]);

glob.match("src/index.ts"); // true
glob.match("package.json"); // true
glob.match("src/index.test.ts"); // false

for await (const file of glob.scan(".")) console.log(file);
```

- `match()` is true for a path that one of the patterns matches.
- A scan returns what the scan of each pattern returns: every path once, in no specified order.
  It takes the options of a scan of one pattern. It works under `/$bunfs/` in a compiled
  executable.
- An entry that starts with an odd number of `!` excludes what it matches, as the `ignore`
  option of a scan does (2026-08-22). It applies to every other entry, wherever it is in the
  array. A scan does not enter a directory that it matches, and `match()` is false for every
  path below that directory. `!(` starts a group and does not count. `\!` is the character. An
  even number of `!` excludes nothing and is dropped: `!!x` is `x`.
- An array without an entry that says what to match matches nothing, and a scan of it opens no
  directory.
- A `./` in front of an entry does not count. `["./src/*.ts", "src/*.ts"]` returns
  `src/index.ts` once, and `!./src/**` excludes what `!src/**` excludes. `match()` of an array
  drops the `./` of the path too, also when the array has one entry. What follows the `./`
  starts in the same directory: `.//src` is `src`, and `./!x` is the file `!x`.
- A string is what it was. `new Glob("!*.ts")` still negates the pattern, and a scan for
  `"./src/*.ts"` still returns `./src/index.ts`.
- Bun reads the array in the constructor, once. A later change to the array changes nothing. An
  element that is not a string is a `TypeError` with `ERR_INVALID_ARG_TYPE`
  (`element of patterns must be a string`). A Proxy of an array and an iterable are not arrays.
  What is neither a string nor an array gets `pattern must be a string or an array of strings`.

How it is built.

- `Glob.bind.ts` gives `construct` two signatures: a string (`Glob::constructor`) and an array
  of strings (`Glob::from_list`). bindgen wrote several constructors only for a `webIDL` class.
  `cppOverloadedConstructor` in `src/codegen/bindgen-emit.ts` now writes them for a class that
  is not `refCounted`, if they take the same number of arguments, with the dispatch that a
  function with overloads has. For `Glob` the dispatch is one test: an array goes to the second
  signature, and everything else goes to the first, which reports the error.
- The struct is `enum Glob { One { pattern, shape }, Many(Box<PatternList>) }` in
  `src/runtime/api/glob.rs`. A const assert keeps it at 56 bytes, so the object is 80 bytes as
  before. Every array is `Many`, also one with one entry.
- `src/glob/ignore.rs` has the two types that own the rules. `IgnoreList` is what a scan leaves
  out. It is in the `ignore` commit of 2026-08-22 since today (see the rebase of the day). This
  commit adds `PatternList`, the list of a `Glob`. It finds the entries with an odd number of
  `!` (through `matcher::negations`, so the list and the matcher count alike), drops the `./`
  and an even number of `!`, and answers `matches(path)`.
- `match()` of a list takes time that is linear in the length of the path. `PatternList` keeps
  each `!` entry in two forms: as it is, and as the pattern for what is below a directory that
  the entry matches (`dist` and `dist/` give `dist/**`, `**/` gives `*/**`). An entry that
  matches all of that itself, such as `dist/**`, has no second form.
- A scan has one plain `GlobWalker` for each entry that says what to match
  (`AnyGlobWalker::Each`). The walkers walk one after the other, and each is dropped when it
  has walked. The map of found paths goes from one walker to the next, and a walker does not
  report a path that is in the map. `Glob.scan()` runs the whole list as one job of the work
  pool.
- The walkers share the `IgnoreList` of the `Glob` through an `Arc`. If the scan has an
  `ignore` option too, the list of the option holds the list of the `Glob` as its parent, and
  no pattern is copied.
- A walk asks a pattern as it is, and `match()` of a list asks the prepared form. A prepared
  pattern builds a program once it was asked about 33 paths. A first version prepared the
  patterns of every scan, and a scan with three `ignore` patterns on a tree of 43 entries took
  28% more instructions.
- A list tells the garbage collector what it holds when it is made
  (`vm.report_extra_memory()` in `from_list`, the report without an owner, as 12 other places
  in `src` make it). The collector counts that until its next full collection. A string `Glob`
  has nothing to tell and calls nothing.
- `GlobWalker.rs` gets no code for lists. This commit changes one comment in it.

What the design review decided, before the code. It compared six designs: a list mode in the
shared walker that reads each directory once, the same for entries below `cwd` only, one walker
for each pattern, a cache of directory listings, a crossing component in the matcher, and no
change.

- It picked the list mode in the walker, with a confidence of 0.6, and left one question for a
  maintainer: can a feature commit edit the shared walker at all? One of its three answers was
  no: put the API on one walker for each pattern, and land the list mode after it.
- The cache lost because it replays listings and merges nothing (16.6 MB of peak memory against
  7.6 MB in its measurement). The crossing component lost because a list scan would no longer
  be the union of its entries.
- I built the pick first: `GlobWalker<A, SENTINEL, const LIST: bool>`, about 550 more lines in
  `GlobWalker.rs`. For three `**` patterns on a tree of four directories it made 4 `openat` and
  8 `getdents64`, as one pattern does. It agreed with the union of the single scans on 59,640
  generated lists, and each of nine mutations of it failed a test.

What the reviews of the diff found. There were two. The first read the build with the list mode
and said: cut the work in three. Repair the `ignore` commit, where a `./` decided what a scan
left out. Put the API on plain walkers. Land the list mode later, as a commit of its own with
numbers from a release build. Nothing in soup is published, so a day costs no user anything.
The second read the commit that was cut so, which was pushed for some hours as 144a6ff874f. It
found these faults in it, and each has a test now:

- An array with one entry was stored as a string pattern. So
  `new Glob(["./src/*.ts"]).match("./src/index.ts")` was false, and true with the entry twice.
- The `./` was cut off as text. `[".//src/*.ts"]` scanned `/src` at the root of the file
  system, `["./!*.ts"]` negated, and `!.//src/**` excluded nothing.
- An even number of `!` stayed on the pattern. The matcher toggles it, and the walker read
  `!!**` as a name: `["!!**/*.ts"]` scanned one level.
- The collector got one call of the two that its protocol has: the report when the memory is
  taken, and not the one when the object is marked. With 50 lists of 300 entries held at a
  time, 8,000 lists grew the process by 255 MiB. With the report
  without an owner they grow it by 13 MiB (22 MiB without `--smol`), and 200,000 lists with
  1,000 held by 66 MiB. `estimatedSize` on the class is the other way. It costs every
  `new Glob(string)` 15 instructions more, so it is not taken.
- Every scan with `ignore` prepared its patterns, as said above: 19% more instructions with one
  pattern and 28% with three on 43 entries. My table had 9 and 855 entries and did not show it.
- `match()` and a scan gave two answers for `!**/`, for a `\` at the end of an entry and for
  `!dist/*`, which left out the directory `dist` too. They give one now.
- A scan with `ignore: []` on a list copied the `!` entries of the `Glob` into a new list. It
  shares the list of the `Glob` now.
- A walker that had walked stayed alive until the scan ended: 432 MiB more for 100 `**`
  patterns over 20,000 directories, in the review's measurement.
- What is neither a string nor an array was told `pattern must be a string`.
- The test that compares a list with the scans of its patterns took the `./` off the pattern
  with the rule that it tests. It scans each pattern as it is written now, and takes the `./`
  off the paths.

The second review also asked for three things that this commit does otherwise:

- The change to bindgen as a commit of its own, because the rule that it relaxes is five days
  old upstream (oven-sh/bun#49372). Here one feature is one commit. The rule is as narrow as
  `Glob` needs it: no `refCounted` class, and the same number of arguments. For upstream the
  part is `cppOverloadedConstructor`, the two asserts, the paragraph in `bindgen.mdx` and the
  cases in `bindgen.test.ts`. Without it the constructor takes a union, which costs
  `new Glob(string)` 44 instructions (24.0 to 24.8 ns became 27.4 to 28.5 ns in the first
  review).
- One path that every `!` entry and `ignore` pattern is asked about, for every walker. The
  `ignore` commit has that for a relative pattern now: the normalized path from `cwd`, with
  `absolute` and without it. An absolute pattern is still asked about the full path.
- Rows in `bench/glob`. The bench needs `fast-glob` from `bench/node_modules`, which this
  machine does not have and cannot install.

Known, and not solved here.

- A `{a,b}` or `@(a|b)` group with a `/` in it scans nothing in an entry, as in a string
  (oven-sh/bun#32596). `match()` knows such a group, so it works in a `!` entry. The docs say
  it, and a `test.failing` row pins it.
- For a `!` entry with a `/` at the end of an alternative, as `!{dist/,build/}`, a scan skips
  the directories and `match()` is still true for what is below them. A `test.failing` row
  pins it.
- `match()` asks every `!` entry about all the directories above a path. A walk does not ask
  about the directories that an absolute pattern names before its first wildcard, or about a
  `..` that a pattern starts with. For `["/app/node_modules/zod/*.js", "!**/node_modules"]` a
  scan returns the files and `match()` is false for them. A `test.failing` row pins it.
- `match()` does not know whether a path is a directory. `["**", "!build/"]` matches `build`,
  and a scan with `onlyFiles: false` leaves `build` out.
- Only the `./` in front is dropped. `["src/./*.ts", "src/*.ts"]` returns `src/./index.ts` and
  `src/index.ts`.
- A `!` entry that is relative does nothing against an absolute entry, and the other way
  round.
- If one pattern cannot start, the scan throws, as the scan of that pattern does. An absolute
  pattern in a directory that does not exist is `ENOENT` for the whole list.
- The tree has other lists with `!`, and they count differently. In fast-glob every entry that
  starts with `!` excludes. `Bun.Archive`, `import.meta.glob` and the lint globs take exactly
  one `!`, and an array of only `!` entries includes everything else in `Bun.Archive`, where it
  matches nothing here. The `workspaces` of a package and `--watch-exclude` count every `!`,
  also the one of `!(`. `fs.glob` of Node.js has no `!` entries: it takes `exclude`.
- A pattern that is matched often builds a program of some kilobytes. The collector does not
  know of it, for a list and for a string alike.
- `test/js/bun/glob/leak.test.ts` has a case from upstream, `leaks > scan`, that reads 408 MB
  against its bound of 400 MB on the debug build with ASAN, with and without this commit. It
  was handed off to upstream's queue.

What was checked.

- Tests, on the debug build: `scan.test.ts` (32 new cases in `a list of patterns`, among them
  ten rows that are compared with fast-glob 3.3.1, and a comparison of 1,640 lists of two
  patterns, under seven sets of options, with the union of the single scans), `match.test.ts`
  (20 new, among them 784 lists whose `match()` is asked about every file that their scan
  finds, and a row for each shape of a `!` entry), `proto.test.ts` (2 new),
  `path-length.test.ts` and `matches-glob.test.ts`: 903 pass and 4 are skipped, as before. Five
  new cases in `leak.test.ts` pass, and so does `compile-asset-bunfs.test.ts` (11), where one
  case scans lists under `/$bunfs/` now.
- On the release build of the stack without this commit, 58 cases fail: 31, 18, 3, 5 and 1.
  The three new cases that do not are the `test.failing` rows.
- Four mutations, in one build. Without the report to the collector, the three leak cases that
  make lists read 365 MiB against a bound of 100. Without the form for what is below a
  directory, 14 of the 20 list cases of `match.test.ts` fail. With every pattern asked with a
  `/` at its end, the `dist/*` case of the `ignore` option fails. With an even number of `!`
  left on the pattern, the `!!**` rows and the `./` row of `scan.test.ts` fail.
- bindgen: `test/internal/bindgen.test.ts` has the two rules and a case for the dispatch. It,
  `bindgen-declared-results.test.ts`, `aot-schema-generator.test.ts`,
  `test/internal/builtins-table/` and `test/aot/builtins/proven-returns.test.ts` pass on the
  debug build (414, and 7 skipped).
- AOT: a new program, `what-a-glob-scans/a-list-of-patterns-is-read-when-the-glob-is-made.js`,
  and the 11 other programs under `test/aot/parallel` that name `Bun.Glob` print under
  `--compile --aot` what plain Bun prints, in all four ways. One of them does so only after
  the repair that the rebase of the day names.
- `cargo check` of `bun_glob` and `bun_runtime` for the 12 targets of CI, `cargo clippy` of
  both, `cargo fmt --all --check`, prettier on the changed files, the source lints (224) and
  `test/integration/bun-types` (30) pass.
- Not run: Windows and macOS, beyond `cargo check`. The docs say that an entry is written with
  `/` on every platform, and one row of `match.test.ts` is for `\` in a path on Windows. The
  whole workspace was not checked for the 12 targets, because the disk has no room for it.
  `bun_runtime` is the only crate that calls what changed in `bun_glob`.

What it costs. Instructions are counted with `qemu-x86_64 -one-insn-per-tb` on release builds,
with `BUN_JSC_useJIT=0`, as the difference between two loop lengths. "Before" is the stack with
the repaired `ignore` commit and without this commit (b935a5697f4), and "after" is this commit.

- `new Bun.Glob("**/*.ts")`: 413 before, 422 after: the test for an array, and the `heap`
  argument that both signatures have.
- `glob.match()` of a string `Glob`: 1,043 and 1,045.
- `scanSync()` of `**/*.ts` without `ignore`: 36,842 and 36,838 on a tree of 9 entries, 239,847
  and 240,237 on 43, 1,241,767 and 1,239,331 on 855.
- `scanSync()` with three `ignore` patterns: 43,866 and 44,185 on 9 entries, 284,664 and
  286,565 on 43, 1,577,192 and 1,587,952 on 855. That is 0.7% each, for the prepared form that
  an `IgnoreList` keeps beside each pattern and for the test for a parent.
- The text of the binary grows by 4,864 bytes.
- The repair of the `ignore` commit has a cost of its own, against the stack of 2026-11-25.
  With three `ignore` patterns: 43,058 became 43,866 on 9 entries (1.9%), 282,970 became
  284,664 on 43 (0.6%), and 1,567,829 became 1,577,192 on 855 (0.6%). A scan without `ignore`
  differs by up to 0.7% between two builds. The text grows by 8,448 bytes.
- A list: `new Glob()` of three entries is 4,220 instructions, and `match()` with two entries
  and one `!` entry is 1,595. A scan of three `**` patterns on the 9 entries is 65,158, against
  36,951 for one pattern, 51,762 for `**/*.{ts,json,md}` and 82,015 for three `Glob`s and a
  `Set`. It makes 12 `openat` and 24 `getdents64`, three times what one pattern makes.
- `match()` of a list with two `!` entries takes 0.06 ms for a path of 16 KB and 2.6 ms for
  800 KB. The first build took 179 ms for 16 KB, because it asked every `!` entry about every
  directory above the path.
- `Glob.scan()` of a list is one job on one thread. For patterns in different directories,
  a `Glob` for each and `Promise.all` can take less wall time. The docs say so.

Not in this commit.

- The list mode of the walker, which reads a directory once for all the patterns that reach
  it. It is built and kept out of the stack. Before it lands it needs: numbers from a release
  build against one brace pattern and against scans in parallel, a count of directory reads in
  a test that every platform runs, no restart of the walk at 127 components, the branch for
  file systems that do not tell the type of an entry under a test, a list scan that fails a
  `stat`, entries that start at the root on Windows, and a clean `cargo clippy`.
- The other places that run one walker for each pattern of a list: `import.meta.glob([...])`,
  the `workspaces` globs, the project globs of `bun lint`, the entry globs of `--aot`, and
  `bun ./a/*.html ./b/*.html`.
- The guide for TanStack Start. Its server is TanStack's file, and an array throws on every
  released Bun.
- A cherry-pick of this commit onto upstream needs the `ignore` commit of 2026-08-22 under it.

The rebase of the day.

- Upstream moved by 1 commit, to e13b16bc7ed (oven-sh/bun#49578). 85 patches went onto it. None
  stopped the rebase, and none was dropped.
- Three older patches were repaired. Each repair is in the commit of its patch.
  - `redis.multi()` (2026-10-20): the release build of the stack did not compile. The patch
    asserted that a client is at most 512 bytes. Upstream's client is 512 bytes now, and the
    two fields of the patch make it 520. The assert is gone.
  - The `ignore` option (2026-08-22) has five repairs, and each has a test. A `./` in front of
    the scanned pattern made a scan ignore nothing. `absolute` changed what a pattern was asked
    about when the scanned pattern had a `..` or a `.` in it. `dist/*` left out the directory
    `dist` with what is in it. `.//src` was read as `/src`, and `./!x` as a negation. The
    patterns and the question about a path moved out of the walker into `bun_glob::IgnoreList`
    (`src/glob/ignore.rs`). The commit with these repairs was built and tested without the
    commit of today too: the glob tests pass on both builds of it, and its release build is
    the "before" of the numbers above.
  - `Bun.JWT` (2026-09-14), `Bun.Queue` (2026-10-06) and `Bun.SMTPClient` (2026-11-10): the
    AOT program `closed-world/library-code-from-evaluated-text-refused.js` lists the members of
    `Bun` that a closed executable refuses when the program never uses them. It failed,
    because the three are such members and the list did not have them. Each patch adds its
    name now.
- The fork's three workflows were green for the push of 2026-11-25.
- Only the tip of the stack and the commit under it were built, each as a debug build and as a
  release build.

Files: `src/runtime/api/Glob.bind.ts`, `src/runtime/api/glob.rs`, `src/glob/ignore.rs`,
`src/glob/GlobWalker.rs` (a comment), `src/glob/lib.rs`, `src/codegen/bindgen-emit.ts`,
`src/codegen/bindgen-lib-internal.ts`, `packages/bun-types/bun.d.ts`, `docs/runtime/glob.mdx`,
`docs/project/bindgen.mdx`, `test/js/bun/glob/scan.test.ts`, `test/js/bun/glob/match.test.ts`,
`test/js/bun/glob/proto.test.ts`, `test/js/bun/glob/leak.test.ts`,
`test/js/node/path/matches-glob.test.ts`, `test/bundler/compile-asset-bunfs.test.ts`,
`test/internal/bindgen.test.ts`, `test/integration/bun-types/bun-types.test.ts`,
`test/integration/bun-types/fixture/bun.ts`,
`test/aot/parallel/what-a-glob-scans/a-list-of-patterns-is-read-when-the-glob-is-made.js`.

### 2026-11-27: `db.backup()` in `bun:sqlite`, a copy of a database that is in use, a few pages in each turn of the event loop

A program had two ways to copy its SQLite database, and each is one blocking call. On a 308 MB
database `VACUUM INTO` stalled the event loop for 414 ms, and `db.serialize()` with `Bun.write`
for 321 ms with the whole database in memory (the release build of upstream). `backup()` of
`node:sqlite` is in Bun, but it copies everything inside the call too: 185 ms, where Node.js
v26.3.0 ran 446 timer callbacks and 236 queries during the same copy. oven-sh/bun#22954 asks for
a backup in `bun:sqlite` since September 2025 (4 thumbs up, ENG-20627). theshadow27 wrote a
`backupTo()` twice: oven-sh/bun#26880 was closed on 2026-10-17 with the note that a synchronous
copy exists already and that the shape is one decision, and oven-sh/bun#26884 was closed by the
inactivity sweep on 2026-11-27 without a review. better-sqlite3, which `bun:sqlite` follows, has
`db.backup()`. Now `bun:sqlite` has it, with that signature:

```ts
import { Database } from "bun:sqlite";

const db = new Database("app.sqlite");

await db.backup(`backup-${Date.now()}.sqlite`);

const { totalPages } = await db.backup("backup.sqlite", {
  attached: "main",
  progress({ totalPages, remainingPages }) {
    console.log(
      `${(((totalPages - remainingPages) / totalPages) * 100).toFixed(1)}%`,
    );
    return 200; // the pages of the next steps. 0 pauses, and a throw cancels.
  },
});
```

- It copies with the Online Backup API of SQLite: 100 pages, then the event loop runs, then the
  next 100. For a copy of the 308 MB database to a new file, the longest gap between two turns of
  the event loop was 6.7 ms (the median of 10 runs on the debug build, where `VACUUM INTO` was
  one gap of 862 ms and `backup()` of `node:sqlite` one of 513 ms).
- What the same `Database` writes during the copy is in the backup: SQLite copies a page again
  when that connection changes it. The promise resolves to `{ totalPages, remainingPages: 0 }`.
- A write by another connection, and every write to a database in memory, makes SQLite start
  the copy again from the first page. A database that is written in every turn of the event loop
  would never be copied at 100 pages a turn. So each time the copy starts again, the steps get
  twice as large, until one step copies every page. A number that `progress` returns does not
  make a step smaller than that. better-sqlite3 and Node.js do not do this.
- While the `Database` is inside a write transaction of its own, and while another connection
  holds a lock that a step needs, the copy tries again after 1 ms, then after 2 ms more, and so
  on up to 256 ms. A step does not wait inside SQLite for the `busy_timeout` of the `Database`.
- `progress` is called before the first page is copied and after each step that leaves pages.
  A number that it returns is the size of the next steps, `0` pauses, `Infinity` copies the rest
  in one step, and what it throws cancels the copy. It runs in the async context of the call.
- A file that is not at the destination is made, written without a wait for the disk, and
  synced once at the end. If the copy does not end, the file is removed.
- A database that is at the destination is replaced in place, in one transaction of SQLite. If
  the copy fails or is cancelled, that database is as it was. One in write-ahead mode is changed
  to rollback mode first. The docs say what else such a copy means: other connections to that
  database can get `SQLITE_BUSY`, a killed process leaves a `-journal` that SQLite needs, and the
  thread of the program waits for the disk every few megabytes.
- `close()` of the `Database`, with and without `true`, cancels a copy that has not copied its
  last page: the promise is rejected with `Database has closed`.
- Every failure is a rejection, as in better-sqlite3, with its messages for the arguments. A
  destination that is the file of the database itself is a `TypeError`, under any name: a
  symbolic link, a hard link, another spelling of the path. A second backup to a file is
  rejected while the first one runs.
- A copy keeps the process alive. `process.exit()`, the termination of its Worker, the disposal
  of the `Bun.ModuleGraph` whose script started it, and the next file of `bun test --isolate`
  cancel it and settle nothing.

How it is built.

- One class does the copy: `DatabaseBackup` in `src/jsc/bindings/sqlite/JSSQLStatement.cpp`,
  beside the connection that it copies from. The thread of the connection calls
  `sqlite3_backup_step()`, because a connection of Bun has no mutex (`SQLITE_CONFIG_MULTITHREAD`
  in `Bun__initializeSQLite`), and a mutex costs every row of every query.
- A step is a task on the queue that runs after the event loop has polled
  (`ScriptExecutionContext::postTaskAfterYield`). A copy without a `progress` callback makes no
  JavaScript object in a step.
- The copies that have not ended are in a list of the VM (`JSVMClientData::sqliteBackups`). What
  is queued for a copy (a task, a timer, work on the pool) carries the id of the copy and looks
  it up there, so nothing that is queued holds a copy that has ended. `VersionSqlite3` has no
  new member.
- A step is a call on the connection that no script made. So it does what `CHECK_NOT_BUSY` does
  for a call of script: it waits while a statement of the connection is inside a callback, and
  it finalizes the statements that the collector left for the next call. Such a statement can
  hold the write lock that the step waits for.
- Until 2026-12-05 a step also waited on its timer while a macro ran, because the event loop
  that a macro waited in ran the timers of the program and not its tasks. Upstream runs macros
  on a thread of their own since oven-sh/bun#49991 and has no event loop inside a call anymore
  (oven-sh/bun#50072), so that wait is gone, and so are the two tests that ran an event loop
  inside a function of a statement and inside a macro.
- Before a step the copy reads `PRAGMA busy_timeout` of the source and sets it to 0 for the
  step. With the timeout in place, a step whose source is locked by another connection sleeps
  inside SQLite, on the thread of the program, for as long as the program allowed its own
  queries to wait.
- A copy that waits has a `setInterval` timer of the runtime, which the fake timers of a test
  do not replace. It is a timer that repeats because the runtime does not call a timer while a
  termination is pending, and the VM outlives the termination that the `timeout` of `node:vm`
  makes. A timer that fires once was lost there, and the copy with it. For the same reason a
  step whose `progress` callback is terminated is queued again, and a copy whose timer could
  not be armed gets a task.
- Nothing but SQLite opens the file of the destination while a connection has it. To close any
  descriptor of a file gives up every lock that the process holds on the file, so a sync
  through a second descriptor would leave the copy without its locks.
- SQLite opens the destination without the flag that makes a file. If the file is not there,
  Bun makes it with `O_CREAT | O_EXCL` and SQLite opens it. Only that file is the copy's to
  remove, and only while it is empty: SQLite has rolled back what the copy wrote by then.
- A file that the copy made gets `PRAGMA synchronous=OFF`. After the last page, SQLite is done
  with the source and the copy alone has the destination. Then the file is synced through
  SQLite's own descriptor (`SQLITE_FCNTL_FILE_POINTER` and `xSync`), its directory is synced,
  and the connection is closed. For 1,024 pages or more a thread of the work pool does that,
  and the promise waits for it. A library that was built without mutexes
  (`sqlite3_threadsafe()` is 0) does it on the thread of the connection.
- A database that the copy replaces keeps SQLite's `synchronous=FULL`. Its commit is in the
  last step, on the thread of the program, and it syncs what the whole copy has written. So the
  copy syncs the file itself after each 1,024 pages, and the commit finds little to sync.
- A destination in write-ahead mode is changed to rollback mode before the first page
  (`PRAGMA journal_mode=DELETE`, with `SQLITE_FCNTL_PERSIST_WAL` cleared for the library of
  macOS). Through a log, one write of the program to a page that is copied already made SQLite
  compute the checksum of every frame again in one step, and the close wrote every page once
  more. A log also refuses a source with another page size.
- `VersionSqlite3::close()` ends the copies of its connection first: SQLite keeps a connection
  that a backup reads until the backup has finished. With no copy in the VM, `close()` tests
  one list of the VM for being empty.
- On macOS, where Bun loads the SQLite of the system, `sqlite3_threadsafe` is looked up by the
  first large backup and not when the library is loaded.
- `db.backup()` in `src/js/bun/sqlite.ts` is an `async` method with the checks and the messages
  of better-sqlite3. It makes the native function when it is first called (`$newCppFunction`),
  so a program that imports `bun:sqlite` and never copies has one more function executable and
  no more function objects than before.
- Four small functions in Rust over `bun_sys` (`src/jsc/sqlite_backup.rs`) do what SQLite does
  not do with the file: make it, remove it, sync its directory, and answer whether two paths
  name one file (device and inode, and no answer on a file system without file ids).
- `bun test --isolate` retires the realm of a test file on a VM that lives on.
  `Zig__GlobalObject__retireForTestIsolation` ends the copies there, as the disposal of a graph
  does for `--isolate=modules`. A step would call the `progress` callback of the file.

What the design review decided, before the code. It compared six designs: a loop in
`sqlite.ts` over `setImmediate` (what better-sqlite3 does), one native job on the queue after the
poll, the same job with the work pool for the sync of the file, every step on the work pool
behind a hand-over of the connection, `backupTo()` of oven-sh/bun#26884 as it was written, and no
change.

- It picked the native job with the work pool for the file, with a confidence of 0.72.
- The loop in JavaScript lost because `backup()` of `node:sqlite` has no JavaScript to share it
  with, because it makes a timer object for each step, and because a copy that waits for a lock
  runs the event loop about 1.8 million times a second.
- Steps on the work pool lost because they put a second thread into a connection without a
  mutex, behind a gate that is checked and not held.
- `backupTo()` lost because its default call is one `sqlite3_backup_step(-1)`, nothing in it
  gives the event loop a turn, and a `Database` as the destination crashed in six of seven
  orders of calls.
- It left one question for a maintainer: does `backup()` of `node:sqlite` move onto the job in
  the same commit, or in a second one? It said that the pick is the same either way.

The commit is not the pick as the design review wrote it. Three parts of its plan did not hold,
and the review of the diff is the evidence for each. A fourth thing was not in the plan.

- The plan synced the file before the last step from the work pool, through a descriptor that
  the pool opens by the path. That gives up SQLite's locks (see below). The sync now goes
  through SQLite's descriptor: once at the end on the work pool for a file that the copy made,
  and in pieces on the thread of the connection for a database that the copy replaces.
- The plan parked a copy whose connection is inside a write transaction on the commit hook.
  The hook slots can belong to an extension (see below). The copy waits on a timer.
- The plan wrote the job as a template with a policy for each SQLite module, and `node:sqlite`
  as the second policy. This commit has one class and no second module (see below).
- The plan did not know that SQLite starts the copy of a database in memory again on every
  commit. The steps that get larger are the answer to it.

What the review of the diff found. It read a first cut of this commit, which was not pushed.
Its verdict: the method and its signature are wanted, and the cut was not ready. These are its
findings and what the commit does now.

- The first cut synced the destination from the work pool through a descriptor of its own,
  opened by the path. The close of that descriptor gave up SQLite's locks on the file, with the
  journal on the disk. The review showed `/proc/locks` empty after the sync, and three outcomes
  of one read by another process in that window: a malformed backup, a destroyed old backup, and
  a promise that resolved over the old database. That sync is gone. Nothing but SQLite opens the
  destination.
- The first cut took the commit hook and the rollback hook of the connection, to go on right
  after a `COMMIT`. A connection has one slot for each, and a loaded extension can own it: the
  review counted 1 commit where an extension was due 4. The hooks are gone, and a copy waits on
  the timer only. The price is in "Known".
- A statement that the collector had left for the next call kept the write lock, and the copy
  waited for ever. A step finalizes those statements now.
- The copy took a file for its own when a first open failed and a second open with the create
  flag worked. With no descriptor left for the first open, that was an existing database, and
  the copy removed it later. The exclusive create is the answer. The removal also asks whether
  the file is still empty, and a second copy into one file is rejected.
- The test for "the same file" compared device and inode without a guard for a file system
  that gives 0 for both. It compares the names first now, and ids only if there are ids.
- The docs said that a database at the destination is unchanged if the copy does not complete.
  That holds for `close()`, a throw and `process.exit()`. It does not hold for a killed process
  or for a reader during the copy. The docs say each case now.
- A file that the copy made ran at `synchronous=FULL`: 4 to 6 syncs on the thread of the
  program for a file that is removed on every failure. It runs without a sync now, with one
  sync at the end.
- `PRAGMA busy_timeout` of the source blocked the event loop for that long in each try. See
  above.
- The number that `progress` returns replaced the doubled size of a step, so a callback that
  always returns `100` never copied a database in memory that is written all the time. The
  doubled size is a floor now.
- A termination that the VM outlives left the copy with nothing queued. See above. The test for
  it found the two other cases: the timer that the runtime does not call, and the timer that
  cannot be armed.
- `graph.dispose()` left the promise of a copy that the host had started on a database of the
  graph without an answer. It is rejected with `Database has closed` now.
- `bun test --isolate` ended no copy when it went to the next file. See above.
- `{ attached: undefined }` was an error, and the types allow it. It means `"main"` now.
- The close of a small file went to the work pool too, where it can wait behind other work. Only
  a file of 1,024 pages or more goes there.
- No test reached the work pool: the largest database had 450 pages. No test wrote the source
  through another connection, finished a copy in a Worker, or counted what is held after copies
  that failed. There are tests for each now.
- A `static_assert` on the size of `VersionSqlite3` was compiled out in every build that was
  tested. It is gone.

The review also asked for four things that this commit does otherwise.

- `backup()` of `node:sqlite` on the same job, in this commit or before it. The first cut had a
  base class with five virtual functions "for both modules" and one class of it. The review is
  right that this is the wrong way round. Here one feature is one commit, and `node:sqlite` is a
  change of an API that exists, with two tests that pin its answer for a locked destination. So
  the base class is gone: `DatabaseBackup` is one plain class of `bun:sqlite`. The comment in
  `NodeSqlite.cpp` that proposed steps on the work pool now names this class and says why the
  pool cannot step a connection. See "Not in this commit".
- A default step of about 400 KB at every page size. The step stays at 100 pages, the number of
  better-sqlite3 and of `rate` in `node:sqlite`. The docs say "at the default page size", and a
  test pins 100 pages for 512 and 65,536 bytes.
- Steps that get smaller again after SQLite has stopped starting the copy again, and a bound on
  their size. A bound means a copy that never ends while the writes go on. The size only grows,
  inside one copy.
- The path of the destination and the failed operation in the message of a `SQLiteError`. The
  errors of a backup are built as every other `SQLiteError` of the module is.

Known, and not solved here.

- `backup()` of `node:sqlite` still copies everything inside the call.
- A step runs at the start of a turn of the event loop. A program whose write transactions
  follow each other with no turn between the `COMMIT` and the next `BEGIN` gives the copy no
  step. A test pins it, and the docs say it.
- A database in memory that is written during the copy is copied in one step in the end, which
  blocks as `serialize()` does. A snapshot with `sqlite3_serialize` and a write on the work pool
  would not block, and is not built.
- A copy onto a database of the same size takes about twice as long as a copy to a new file,
  because SQLite writes each old page to its journal first. Its longest turn is the last one,
  which removes that journal: 42 ms at 308 MB and 15 ms at 82 MB on the debug build.
- A destination in write-ahead mode that another connection has open stays in that mode. Its
  pages go through the log, with the costs that the change of mode avoids.
- A dangling symbolic link at the destination is an error: the exclusive create does not follow
  it.
- Two processes that start a backup to one new file at the same moment: one of them is
  rejected with `unable to open database file`, or, if the one that made the file fails, the
  other writes into a file that has no name anymore.
- The sizes count pages: a step of a database with pages of 64 KB is 6.4 MB, and a database
  that is replaced is synced every 64 MB then.
- The termination of a Worker waits for the sync that the work pool has started. `process.exit()`
  does not. The file has every page in both cases, and after the exit the disk may not have it
  yet.
- A copy that `close()` cancels and that nobody waits for is an unhandled rejection.
- There is no `AbortSignal`: `close()`, a throw from `progress` and the end of the process
  cancel a copy.
- The branch for a library without mutexes runs in no test: no build of Bun has such a library.
- A library that reads a name with `file:` in front as a URI (the SQLite of a Linux
  distribution does, and the one in Bun does not) rejects such a destination if the file is
  not there. The copy has made a file with the whole name by then, and removes it.

What was checked.

- Tests, on the debug build: `describe("db.backup()")` in `test/js/bun/sqlite/sqlite.test.js` has
  85 cases. All of `test/js/bun/sqlite/` passes (767, and 2 are skipped, as before), with
  `BUN_JSC_validateExceptionChecks=1` for the 85 too. `node-sqlite.test.ts` passes (155), and so
  do the rows of `bun:sqlite` in `members-of-prototype-objects-for-any-receiver.test.ts`.
- On the release build of upstream, the 85 cases fail.
- The cases that another cut failed: a copy of 1,200 pages with `close()`, `process.exit()` and
  the termination of its Worker after the last page, a copy that ends in a Worker, `close()`
  while the copy waits for a lock and while it is paused, a write by another connection to a
  source in rollback mode and in write-ahead mode, a destination in write-ahead mode (with
  another page size, with a log that a process left behind, with a write to a page that is
  copied already), a `busy_timeout` of 10 seconds, a `node:vm` timeout, a statement that the
  collector left, `bun test --isolate`, and 101 rounds of five copies that end in five ways,
  after which the process holds no `SQLDatabase` and as many protected objects as before.
- Nine mutations, in four builds. Without the change to rollback mode, the two cases for a
  destination in write-ahead mode fail. Without the finalizing of the collector's statements,
  that case waits for ever. With the busy timeout left in place, its case takes 10 seconds.
  Without the check for a second copy into one file, without the end of the copies at the next
  test file, without the queueing after a termination, without the task for a timer that
  cannot be armed, and with a timer that fires once, the case of each fails. Without the floor
  under the size of a step, four cases fail. A tenth mutation failed no test: a guard for a
  step that starts while a termination is pending. The runtime starts no step then, and the
  guard is gone.
- `cargo check -p bun_jsc` for the 12 targets of CI, `cargo clippy -p bun_jsc`,
  `cargo fmt --all --check`, `clang-format` and prettier on the changed files, and
  `test/integration/bun-types` (30) pass. The source lints pass on the release build of upstream
  (233). On the debug build two of them take longer than their 5 seconds, with and without this
  commit.
- macOS loads the SQLite of the system through `lazy_sqlite3.h`. A debug build for Linux that
  loads SQLite the same way (`--static-sqlite=off`, SQLite 3.46.1 of the distribution) passes
  the 85 cases. Its first link failed: a step called `sqlite3_column_int`, which that header
  does not have. The step reads the column with `sqlite3_column_int64` now.
- The branch for a library without mutexes, by hand on that build: with a SQLite that was
  compiled with `SQLITE_THREADSAFE=0` and loaded through `Database.setCustomSQLite()`, the two
  syncs of a new file of 1,305 pages are on the thread of the program. With the library of the
  distribution they are on a thread of the work pool.
- `test/internal/builtins-table/` passed for the first cut (149). The rows of the native
  function did not change since, and the four files that read them pass for this cut (27).
- Not run: macOS and Windows, beyond `cargo check`. No release build of this commit: the
  machine could not link one. So every time below is from the debug build with ASAN, and the
  sizes are from one object file that was compiled with the flags of the release build.

What it costs. The times are the longest gap between two turns of the event loop, in
milliseconds, as the lowest, the median and the highest of 10 runs that took turns.

| 308 MB, a source in write-ahead mode                      | gap                 | the copy takes |
| --------------------------------------------------------- | ------------------- | -------------- |
| nothing but a timer                                       | 1.6, 2.4, 3.9       |                |
| `db.backup()` to a new file                               | 6.4, 6.7, 6.9       | 587 ms         |
| `db.backup()` onto the last backup                        | 37.1, 41.6, 43.4    | 1,135 ms       |
| the same, with one write to a page that is copied already | 38.0, 40.9, 51.0    | 1,072 ms       |
| `VACUUM INTO`                                             | 796.6, 862.0, 899.0 | 861 ms         |
| `backup()` of `node:sqlite`                               | 487.4, 513.1, 591.2 | 512 ms         |

| 82 MB, a source in rollback mode   | gap                 | the copy takes |
| ---------------------------------- | ------------------- | -------------- |
| nothing but a timer                | 1.9, 2.5, 3.5       |                |
| `db.backup()` to a new file        | 6.2, 6.3, 7.2       | 178 ms         |
| `db.backup()` onto the last backup | 14.4, 15.4, 16.8    | 352 ms         |
| `VACUUM INTO`                      | 221.6, 244.5, 276.6 | 243 ms         |
| `backup()` of `node:sqlite`        | 137.6, 143.0, 168.4 | 142 ms         |

- A program that never calls `backup()`: the module of `bun:sqlite` is 1,121 bytes larger
  (18,069 to 19,190 in the debug build), with one more function executable and no more
  function objects in a realm that imports it. `close()` tests one list of the VM for being
  empty. The six host functions of a query and of `close()` have the same instructions as
  before (`llvm-objdump` of the object file, with the addresses taken out). A connection has the
  size that it had. The text of `JSSQLStatement.cpp.o` grows by 10,161 bytes (125,429 to
  135,590). On macOS a process looks up no symbol more when it loads SQLite.
- A copy to a new file of 308 MB: no `fsync` on the thread of the program, and two on a thread
  of the work pool (the file and its directory). The thread of the program makes 75,190
  `pread64` and 75,191 `pwrite64`, at most 524 between two waits of the event loop. The promise
  resolves when the work pool is done: about 120 ms after the last step here.
- A copy onto a database of the same size: 422 `fsync` on the thread of the program, the
  longest of them 4.9 ms. 68 are the copy's, for the database (one after each 11 steps), and the
  others are SQLite's, for its journal. Without those 68 the last step synced the whole file:
  the gaps were 191.9, 220.5 and 285.2 ms. The thread makes 150,557 `pread64` and 301,122
  `pwrite64`: each old page goes to the journal before its new content is written.
- Each step prepares, runs and finalizes `PRAGMA busy_timeout` on the source.
- A copy that waits makes a timer object each time its delay doubles, and none once the delay
  is 256 ms: that timer repeats. A copy whose lock was released after 3 seconds went on 87 ms
  later.
- A copy holds two or three objects for the collector (the promise, the `Database`, and the
  callback if there is one), and one more while it waits (the timer). After its end it holds
  none.

Not in this commit.

- `backup()` of `node:sqlite` on the steps of this class, so that it stops blocking. That is a
  commit of its own: it changes when the promise of an API that exists settles, and two cases
  in `node-sqlite.test.ts` (a backup onto its own file, and onto a locked destination) pin what
  it answers today. The class then needs what that module decides otherwise: the name of the
  target database, the flags of the open, and what a step that never advanced means.
- A backup for the SQLite adapter of `Bun.SQL`, which still has `VACUUM INTO` only.
- A copy of a database in memory through `sqlite3_serialize` and the work pool.
- An `AbortSignal` option.
- A copy to a second file that is renamed over the destination. SQLite's documentation says
  what a rename does to a database that another connection has open, and the review of the diff
  said no to it.

The rebase of the day.

- Upstream moved by 2 commits, to d82a8a7b96a (oven-sh/bun#49636). 86 patches went onto it. None
  stopped the rebase, and none was dropped.
- The fork's three workflows were green for the push of 2026-11-26.
- Upstream moved by 5 more commits while this commit was written, to c43e176916f. The stack is
  not on them. A rebase onto them stops at the second patch, the `wc` builtin of the shell
  (2026-08-15): oven-sh/bun#49670 changes who owns a queued task, and `src/runtime/dispatch.rs`
  of the patch has a task of the old kind. 68 of the 86 patches touch a file that the 5 commits
  touch. That is the work of the next rebase.
- Only the tip of the stack was built, as a debug build.

Files: `src/jsc/bindings/sqlite/JSSQLStatement.cpp`, `src/jsc/bindings/sqlite/JSSQLStatement.h`,
`src/jsc/bindings/sqlite/lazy_sqlite3.h`, `src/jsc/bindings/sqlite/NodeSqlite.cpp` (a comment),
`src/jsc/bindings/BunClientData.h`, `src/jsc/bindings/ZigGlobalObject.cpp`,
`src/jsc/sqlite_backup.rs`, `src/jsc/lib.rs`, `src/js/bun/sqlite.ts`,
`src/codegen/builtins/host/features-bun.builtins.ts`,
`src/codegen/builtins/host/native-functions.builtins.ts`, `packages/bun-types/sqlite.d.ts`,
`docs/runtime/sqlite.mdx`, `test/js/bun/sqlite/sqlite.test.js`,
`test/integration/bun-types/fixture/sqlite.ts`,
`test/js/node/__snapshots__/members-of-prototype-objects-for-any-receiver.test.ts.snap`.

## Dropped

- 2026-08-31, user-defined functions for `bun:sqlite` (`db.function()`): dropped on 2026-10-17.
  oven-sh/bun#45304 adds `db.function()` upstream, with the same better-sqlite3 signature and
  options, and `db.aggregate()` next to it.
- 2026-09-02, zip in `Bun.Archive`: dropped on 2026-10-27. oven-sh/bun#46638 removes libarchive
  from bun, and the patch was libarchive's zip reader and writer behind `Bun.Archive`. Upstream's
  new `src/tar` reads and writes tar only, so zip would need a reader and a writer of its own.
- 2026-09-08, `expect.poll()`: dropped on 2026-11-01. oven-sh/bun#44833, Vitest compatibility for
  `bun test`, adds `expect.poll()` upstream, with the `interval` and `timeout` options.
- 2026-09-12, `import.meta.glob()`: dropped on 2026-11-01. oven-sh/bun#44833 adds it upstream, in
  `bun run`, `bun test`, `Bun.build` and the dev server.
- 2026-09-22, `expect.addSnapshotSerializer()`: dropped on 2026-11-01. oven-sh/bun#44833 adds it
  upstream, with both plugin interfaces of `pretty-format`.
- 2026-10-23, async fake timers (`advanceTimersByTimeAsync()` and the other three): dropped on
  2026-11-01. oven-sh/bun#44833, the pull request the patch took its shape from, landed with the
  four functions and with the limit of `runAllTimers()`.
- 2026-11-07, `build.resolve()` in `Bun.build` plugins: dropped on 2026-11-16. oven-sh/bun#48884
  and oven-sh/bun#49011 rewrite what its native half stood on. A plugin request is a `Box` that
  the plugins hold by an id, `run_resolver` and the plugin's pointer to its build are gone, and a
  `Bun.build` is a task that the bundle thread owns. The call needs a new way from the plugins to
  the bundle that waits for them, so it is a feature to write again and not a patch to port. The
  commit before it, which tells `onResolve` the right `kind`, stays.
- 2026-11-14, the built-in channels of `node:diagnostics_channel` for HTTP servers, sockets,
  child processes and workers: dropped on 2026-11-23. oven-sh/bun#49415 brings the module to
  Node.js 26.12.1 upstream. It publishes the same `http.server.*`, `net.*`, `child_process` and
  `worker_threads` events, has `TracingChannel#hasSubscribers`, and a subscription holds its
  channel there too.
