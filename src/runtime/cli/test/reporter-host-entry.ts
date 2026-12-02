// The program that runs the custom reporters of `bun test`: `--reporter=<module>` and `reporters`
// in bunfig.toml. `bun test` runs it with `bun -e`, in a process of its own that lives for as long
// as the run (ReporterHost.rs, next to this file, is the other end).
//
// fd 3, to `bun test`: one byte at a time.
//   "R"  the reporters are constructed and `onRunStart` has returned: the run can start
//   "E"  a reporter did not load, and no test file is run
//   "D"  the run is over, and every reporter has returned from `onRunComplete`
//   "F"  the same, and a reporter threw or has an error of its own (`getLastError`)
// After "D" the exit code of this process still counts: what a reporter left running can fail.
// fd 4, from `bun test`: what happens in the run, one JSON document per line.
//   {"event":"fileStart","path":"/abs/a.test.ts"}
//   {"event":"testCaseResult","path":"/abs/a.test.ts","numPassingAsserts":1,"result":{...}}
//       `result` is an entry of `assertionResults` of `bun test --reporter=json`
//   {"event":"fileResult","result":{...}}
//       `result` is an entry of `testResults` of `bun test --reporter=json`
//   {"event":"runComplete"}
// The pipe ends after `runComplete`. When it ends without one, the test process is gone, and the
// reporters are told that the run was interrupted.
import fs from "node:fs";
import path from "node:path";

// What this program needs of the runtime. They are bindings of its own, which `--define` and
// `--drop` of the run do not rewrite, and they are taken before a reporter can replace them.
const { Bun, Date, JSON, Map, Set, TextDecoder, TypeError, console, process } = globalThis;
const writeSync = fs.writeSync;
const printError = console.error.bind(console);

const config: ReporterHostConfig = JSON.parse(__REPORTER_HOST_CONFIG__);

const STATUS_FD = 3;
const EVENTS_FD = 4;

// A child that a reporter starts with `process.execArgv` is not to be this program again.
const evalFlag = process.execArgv.indexOf("-e");
if (evalFlag !== -1) process.execArgv.splice(evalFlag, 2);

function report(status: "R" | "E" | "D" | "F") {
  try {
    writeSync(STATUS_FD, status);
  } catch (error) {
    // The test process is gone. The reporters still get to finish.
    if ((error as NodeJS.ErrnoException)?.code !== "EPIPE") printError(error);
  }
}

let failed = false;
function fail(error: unknown) {
  failed = true;
  process.exitCode = 1;
  printError(error);
}
// An error that nothing catches is an error of a reporter. It does not end this process, which
// still owes the other reporters the rest of the run.
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);

const relative = (file: string) => path.relative(process.cwd(), file) || file;

// Jest's `GlobalConfig` and `ProjectConfig`. Where `bun test` has no value for a key that
// reporters read, the key has Jest's default.
const globalConfig = {
  bail: config.bail,
  ci: config.ci,
  collectCoverage: config.collectCoverage,
  coverageDirectory: config.coverageDirectory,
  expand: false,
  findRelatedTests: false,
  json: false,
  maxWorkers: config.maxWorkers,
  noStackTrace: false,
  nonFlagArgs: [],
  onlyChanged: false,
  passWithNoTests: config.passWithNoTests,
  reporters: config.reporters.map(reporter => [reporter.path, reporter.options]),
  rootDir: config.rootDir,
  runTestsByPath: false,
  seed: 0,
  showSeed: false,
  silent: false,
  testNamePattern: config.testNamePattern ?? undefined,
  testPathPatterns: { patterns: [], isSet: () => false, isValid: () => true, toPretty: () => "" },
  testTimeout: config.testTimeout,
  updateSnapshot: config.updateSnapshot,
  useStderr: false,
  verbose: false,
  watch: config.watch,
  watchAll: false,
};
const projectConfig = {
  cwd: config.rootDir,
  displayName: undefined,
  id: "bun",
  rootDir: config.rootDir,
  roots: [config.rootDir],
};
const testContext = { config: projectConfig };
const testContexts = new Set([testContext]);

interface Reporter {
  name: string;
  instance: Record<string, unknown>;
}
const reporters: Reporter[] = [];

const methods = [
  "onRunStart",
  "onTestFileStart",
  "onTestStart",
  "onTestCaseResult",
  "onTestFileResult",
  "onTestResult",
  "onRunComplete",
  "getLastError",
];

for (const { path: file, options } of config.reporters) {
  try {
    const module = await import(file);
    let exported = module.default ?? module;
    // A CommonJS module that was compiled from `export default`.
    if (typeof exported !== "function" && typeof exported?.default === "function") exported = exported.default;
    const isClass = typeof exported === "function" && exported.prototype !== undefined;
    if (isClass) exported = new exported(globalConfig, options, { firstRun: true, previousSuccess: true });
    // A class can do all of its work in its constructor. An object that is no reporter is a
    // module without a default export, or the export of something else.
    const isReporter =
      exported !== null &&
      typeof exported === "object" &&
      (isClass || methods.some(method => typeof exported[method] === "function"));
    if (!isReporter) {
      throw new TypeError(
        `${relative(file)}: a reporter module exports a class as its default export, or an object with the methods of a reporter`,
      );
    }
    reporters.push({ name: relative(file), instance: exported });
  } catch (error) {
    fail(error);
  }
}
if (failed) {
  report("E");
  process.exit(1);
}

// Every reporter that has one of `methods` gets the first of them it has. They are called one
// after the other, and a promise is waited for: a reporter sees the events in their order.
async function dispatch(methods: string[], ...args: unknown[]) {
  for (const { name, instance } of reporters) {
    const method = methods.find(method => typeof instance[method] === "function");
    if (method === undefined) continue;
    try {
      await (instance[method] as Function).apply(instance, args);
    } catch (error) {
      failed = true;
      printError(`error: the reporter ${name} threw in ${method}():`);
      printError(error);
    }
  }
}

const emptySnapshot = () => ({
  added: 0,
  fileDeleted: false,
  matched: 0,
  unchecked: 0,
  uncheckedKeys: [],
  unmatched: 0,
  updated: 0,
});

// Jest's `AggregatedResult`.
const aggregated = {
  numFailedTestSuites: 0,
  numFailedTests: 0,
  numPassedTestSuites: 0,
  numPassedTests: 0,
  numPendingTestSuites: 0,
  numPendingTests: 0,
  numRuntimeErrorTestSuites: 0,
  numTodoTests: 0,
  numTotalTestSuites: config.numTotalTestSuites,
  numTotalTests: 0,
  openHandles: [],
  snapshot: {
    added: 0,
    didUpdate: config.updateSnapshot === "all",
    failure: false,
    filesAdded: 0,
    filesRemoved: 0,
    filesRemovedList: [],
    filesUnmatched: 0,
    filesUpdated: 0,
    matched: 0,
    total: 0,
    unchecked: 0,
    uncheckedKeysByFile: [],
    unmatched: 0,
    updated: 0,
  },
  startTime: config.startTime,
  success: false,
  testResults: [] as ReturnType<typeof toTestResult>[],
  wasInterrupted: false,
};

interface AssertionEntry {
  ancestorTitles: string[];
  fullName: string;
  title: string;
  status: "passed" | "failed" | "pending" | "todo";
  duration: number;
  failureMessages: string[];
  location: { line: number; column: number } | null;
}
interface FileEntry {
  name: string;
  status: "passed" | "failed" | "skipped";
  startTime: number;
  endTime: number;
  message: string;
  assertionResults: AssertionEntry[];
}

// Jest's `AssertionResult`.
const toAssertionResult = (entry: AssertionEntry, numPassingAsserts: number) => ({
  ancestorTitles: entry.ancestorTitles,
  duration: entry.duration,
  failing: false,
  failureDetails: entry.failureMessages.map(message => ({ message })),
  failureMessages: entry.failureMessages,
  fullName: entry.fullName,
  invocations: entry.status === "passed" || entry.status === "failed" ? 1 : 0,
  location: entry.location,
  numPassingAsserts,
  retryReasons: [],
  status: entry.status,
  title: entry.title,
});
type AssertionResult = ReturnType<typeof toAssertionResult>;

const indent = (text: string) => text.replace(/^(?=.)/gm, "    ");

// Jest's `TestResult`: the results of one file.
function toTestResult(entry: FileEntry, testResults: AssertionResult[]) {
  const count = (status: AssertionResult["status"]) => testResults.filter(test => test.status === status).length;
  const numPendingTests = count("pending");
  const failures = testResults
    .filter(test => test.status === "failed")
    .map(
      test =>
        `  \u25cf ${[...test.ancestorTitles, test.title].join(" \u203a ")}\n\n${indent(test.failureMessages.join("\n"))}\n`,
    );
  if (entry.message !== "") failures.unshift(`  \u25cf Test suite failed to run\n\n${indent(entry.message)}\n`);
  const runtime = entry.endTime - entry.startTime;
  return {
    console: undefined,
    displayName: undefined,
    failureMessage: failures.length > 0 ? failures.join("\n") : null,
    leaks: false,
    numFailingTests: count("failed"),
    numPassingTests: count("passed"),
    numPendingTests,
    numTodoTests: count("todo"),
    openHandles: [],
    perfStats: {
      end: entry.endTime,
      loadTestEnvironmentEnd: 0,
      loadTestEnvironmentStart: 0,
      runtime,
      setupAfterEnvEnd: 0,
      setupAfterEnvStart: 0,
      setupFilesEnd: 0,
      setupFilesStart: 0,
      slow: runtime > 5000,
      start: entry.startTime,
    },
    // Jest's rule. A file whose tests `-t` left out has none, and is skipped too.
    skipped: entry.message === "" && numPendingTests === testResults.length,
    snapshot: emptySnapshot(),
    // An error that the file threw outside of its tests.
    testExecError: entry.message !== "" ? { message: entry.message, stack: entry.message } : undefined,
    testFilePath: entry.name,
    testResults,
  };
}

// Jest's `Test`: the file that a result is of.
const tests = new Map<string, { context: typeof testContext; duration: undefined; path: string }>();
const testOf = (file: string) => {
  let test = tests.get(file);
  if (test === undefined) tests.set(file, (test = { context: testContext, duration: undefined, path: file }));
  return test;
};
const started = new Set<string>();
const resultsOf = new Map<string, AssertionResult[]>();

async function fileStart(file: string) {
  if (started.has(file)) return;
  started.add(file);
  await dispatch(["onTestFileStart", "onTestStart"], testOf(file));
}

async function fileResult(entry: FileEntry) {
  await fileStart(entry.name);
  const result = toTestResult(entry, resultsOf.get(entry.name) ?? []);
  resultsOf.delete(entry.name);
  started.delete(entry.name);
  aggregated.testResults.push(result);
  aggregated.numFailedTests += result.numFailingTests;
  aggregated.numPassedTests += result.numPassingTests;
  aggregated.numPendingTests += result.numPendingTests;
  aggregated.numTodoTests += result.numTodoTests;
  aggregated.numTotalTests =
    aggregated.numFailedTests + aggregated.numPassedTests + aggregated.numPendingTests + aggregated.numTodoTests;
  if (result.testExecError !== undefined) aggregated.numRuntimeErrorTestSuites++;
  if (result.skipped) aggregated.numPendingTestSuites++;
  else if (result.numFailingTests > 0 || result.testExecError !== undefined) aggregated.numFailedTestSuites++;
  else aggregated.numPassedTestSuites++;
  await dispatch(["onTestFileResult", "onTestResult"], testOf(entry.name), result, aggregated);
}

let completed = false;
async function handle(event: any) {
  switch (event.event) {
    case "fileStart":
      await fileStart(event.path);
      break;
    case "testCaseResult": {
      await fileStart(event.path);
      const result = toAssertionResult(event.result, event.numPassingAsserts);
      let results = resultsOf.get(event.path);
      if (results === undefined) resultsOf.set(event.path, (results = []));
      results.push(result);
      await dispatch(["onTestCaseResult"], testOf(event.path), result);
      break;
    }
    case "fileResult":
      await fileResult(event.result);
      break;
    case "runComplete":
      completed = true;
      break;
  }
}

// Jest waits for `onRunStart` before it runs a test, and so does `bun test`, which loads the
// first file when it has this answer.
await dispatch(["onRunStart"], aggregated, { estimatedTime: 0, showStatus: false });
report("R");

const decoder = new TextDecoder();
let buffered = "";
try {
  for await (const chunk of Bun.file(EVENTS_FD).stream()) {
    buffered += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffered.indexOf("\n")) !== -1) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line !== "") await handle(JSON.parse(line));
    }
  }
} catch (error) {
  fail(error);
}

// The test process is gone. A file that it was in the middle of has the tests it got to.
if (!completed) {
  const now = Date.now();
  for (const file of [...started]) {
    await fileResult({
      name: file,
      status: "failed",
      startTime: now,
      endTime: now,
      message: "The test process ended before this file was done.",
      assertionResults: [],
    });
  }
}

aggregated.wasInterrupted = !completed;
aggregated.success =
  completed && !failed && aggregated.numFailedTests === 0 && aggregated.numRuntimeErrorTestSuites === 0;
// A reporter may end the process itself in `onRunComplete`, as the last thing it does.
let answered = false;
process.on("exit", code => {
  if (!answered) report(code === 0 && !failed ? "D" : "F");
});
await dispatch(["onRunComplete"], testContexts, aggregated);
for (const { name, instance } of reporters) {
  if (typeof instance.getLastError !== "function") continue;
  try {
    const error = instance.getLastError();
    if (error) {
      failed = true;
      printError(`error: the reporter ${name} has an error:`);
      printError(error);
    }
  } catch (error) {
    fail(error);
  }
}

answered = true;
report(failed ? "F" : "D");
// What a reporter left running finishes, and `bun test` waits for that and for the exit code: an
// error that comes now is still an error of the run.
if (failed) process.exitCode = 1;
