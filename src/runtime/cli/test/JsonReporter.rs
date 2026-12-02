//! `bun test --reporter=json`: Jest's `--json` results document, which is also
//! what vitest's `--reporter=json` produces, so tools written for either read
//! it as is. Written once, at the end of the run, to `--reporter-outfile` or to
//! stdout.
//!
//! ```json
//! {
//!   "numTotalTestSuites": 1, "numPassedTestSuites": 1, "numFailedTestSuites": 0,
//!   "numPendingTestSuites": 0, "numRuntimeErrorTestSuites": 0,
//!   "numTotalTests": 2, "numPassedTests": 1, "numFailedTests": 0,
//!   "numPendingTests": 1, "numTodoTests": 0,
//!   "startTime": 1724500000000, "success": true,
//!   "testResults": [{
//!     "name": "/home/me/app/math.test.ts", "status": "passed",
//!     "startTime": 1724500000001, "endTime": 1724500000050, "message": "",
//!     "assertionResults": [{
//!       "ancestorTitles": ["math"], "fullName": "math adds", "title": "adds",
//!       "status": "passed", "duration": 0.42, "failureMessages": [],
//!       "location": { "line": 4, "column": 1 }
//!     }]
//!   }]
//! }
//! ```
//!
//! One `testResults` entry per test file, one `assertionResults` entry per
//! test. Tests that `-t` or `.only` leave out are not listed, as in the console
//! output. The reporter consumes the same `TestCaseReport` the JUnit reporter
//! does: the serial runner records each test as it finishes, the `--parallel`
//! coordinator replays the workers' records in file order (see
//! `parallel/aggregate.rs`).
//!
//! The custom reporters (`ReporterHost.rs`) are fed from here: each entry
//! goes to their process when it is complete, whether or not the document is
//! written as well.

use std::io::Write as _;

use bstr::BStr;
use bun_core::fmt::format_json_string_utf8;
use bun_core::{Output, time};
use bun_sys::{Fd, File, O};

use crate::cli::test::reporter_host;
use crate::test_command::{TestCaseReport, TestFailure};
use crate::test_runner::execution::{Basic, Result as TestResult};

/// Jest's `testResults[].status`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FileStatus {
    Passed,
    Failed,
    /// Every test in the file is skipped or todo.
    Skipped,
    /// The file threw while loading or outside of any test. Jest reports these
    /// as `failed` and counts them in `numRuntimeErrorTestSuites` as well.
    Error,
}

impl FileStatus {
    fn as_str(self) -> &'static str {
        match self {
            FileStatus::Passed => "passed",
            FileStatus::Failed | FileStatus::Error => "failed",
            FileStatus::Skipped => "skipped",
        }
    }
}

/// How many of a file's tests ended with each Jest status.
#[derive(Default, Clone, Copy)]
struct TestCounts {
    passed: u32,
    failed: u32,
    /// Skipped tests, and every test under `--dry-run`.
    pending: u32,
    todo: u32,
}

impl TestCounts {
    fn add(&mut self, other: &TestCounts) {
        self.passed += other.passed;
        self.failed += other.failed;
        self.pending += other.pending;
        self.todo += other.todo;
    }
}

/// One finished file's serialized `testResults` entry.
struct FileResult {
    status: FileStatus,
    counts: TestCounts,
    json: Box<[u8]>,
}

pub(crate) struct JsonReporter {
    /// Finished files, in completion order.
    files: Vec<FileResult>,
    current: Option<CurrentFile>,
    /// `--reporter=json`. Without it the entries are only for the custom reporters.
    writes_document: bool,
}

struct CurrentFile {
    path: Box<[u8]>,
    start_ms: i64,
    /// Comma separated `assertionResults` entries.
    assertions: Vec<u8>,
    counts: TestCounts,
    /// The errors the file threw outside of any test, one after the other.
    message: Vec<u8>,
}

impl JsonReporter {
    pub(crate) fn init(writes_document: bool) -> Box<JsonReporter> {
        Box::new(JsonReporter {
            files: Vec::new(),
            current: None,
            writes_document,
        })
    }

    /// Called before a file is loaded, with its absolute path. Repeats of the
    /// same file (`--rerun-each`) keep adding to the same entry.
    pub(crate) fn begin_file(&mut self, path: &[u8]) {
        if let Some(current) = &self.current {
            if *current.path == *path {
                return;
            }
            self.end_file(None);
        }
        self.current = Some(CurrentFile {
            path: Box::from(path),
            start_ms: time::milli_timestamp(),
            assertions: Vec::new(),
            counts: TestCounts::default(),
            message: Vec::new(),
        });
        if reporter_host::is_running() {
            let mut event: Vec<u8> = Vec::new();
            let _ = write!(
                &mut event,
                "{{\"event\":\"fileStart\",\"path\":{}}}",
                format_json_string_utf8(path, Default::default()),
            );
            reporter_host::send(&event);
        }
    }

    /// Appends the file's `testResults` entry. An error the file threw outside
    /// of any test is the entry's `message` and makes the file a runtime error
    /// suite. `elapsed_ns` is the file's run time when the caller measured it
    /// (the `--parallel` coordinator replaying a worker's file), else the time
    /// since `begin_file`.
    pub(crate) fn end_file(&mut self, elapsed_ns: Option<u64>) {
        let Some(current) = self.current.take() else {
            return;
        };

        let counts = current.counts;
        let status = if !current.message.is_empty() {
            FileStatus::Error
        } else if counts.failed > 0 {
            FileStatus::Failed
        } else if counts.passed == 0 && counts.pending + counts.todo > 0 {
            FileStatus::Skipped
        } else {
            FileStatus::Passed
        };

        let end_ms = time::milli_timestamp();
        let start_ms = match elapsed_ns {
            Some(ns) => end_ms - (ns / time::NS_PER_MS) as i64,
            None => current.start_ms,
        };

        let mut json: Vec<u8> = Vec::with_capacity(current.assertions.len() + 256);
        let _ = write!(
            &mut json,
            "{{\"name\":{},\"status\":\"{}\",\"startTime\":{},\"endTime\":{},\"message\":",
            format_json_string_utf8(&current.path, Default::default()),
            status.as_str(),
            start_ms,
            end_ms,
        );
        let _ = write!(
            &mut json,
            "{},\"assertionResults\":[",
            format_json_string_utf8(&current.message, Default::default())
        );
        json.extend_from_slice(&current.assertions);
        json.extend_from_slice(b"]}");

        if reporter_host::is_running() {
            let mut event: Vec<u8> = Vec::with_capacity(json.len() + 32);
            event.extend_from_slice(b"{\"event\":\"fileResult\",\"result\":");
            event.extend_from_slice(&json);
            event.push(b'}');
            reporter_host::send(&event);
        }
        if !self.writes_document {
            json = Vec::new();
        }
        self.files.push(FileResult {
            status,
            counts,
            json: json.into_boxed_slice(),
        });
    }

    /// Records one finished test of the current file.
    pub(crate) fn record_test_case(&mut self, t: &TestCaseReport<'_>) {
        use TestResult as R;

        if t.status == R::SkippedBecauseLabel {
            return;
        }
        let Some(current) = self.current.as_mut() else {
            return;
        };
        if t.unhandled {
            let failure = t.failure.as_ref();
            let text = match failure {
                Some(f) if !f.body.is_empty() => f.body.as_slice(),
                Some(f) if !f.message.is_empty() => f.message.as_slice(),
                _ => b"error",
            };
            if !current.message.is_empty() && !current.message.ends_with(b"\n") {
                current.message.push(b'\n');
            }
            current.message.extend_from_slice(text);
            return;
        }

        let status = match t.status.basic_result() {
            Basic::Pass => {
                current.counts.passed += 1;
                "passed"
            }
            Basic::Fail => {
                current.counts.failed += 1;
                "failed"
            }
            Basic::Skip | Basic::Pending => {
                current.counts.pending += 1;
                "pending"
            }
            Basic::Todo => {
                current.counts.todo += 1;
                "todo"
            }
        };

        let mut entry: Vec<u8> = Vec::new();
        let out = &mut entry;
        out.extend_from_slice(b"{\"ancestorTitles\":[");
        for (i, &(name, _)) in t.scopes.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            let _ = write!(out, "{}", format_json_string_utf8(name, Default::default()));
        }
        out.extend_from_slice(b"],\"fullName\":");
        let mut full_name: Vec<u8> = Vec::new();
        for &(name, _) in &t.scopes {
            full_name.extend_from_slice(name);
            full_name.push(b' ');
        }
        full_name.extend_from_slice(t.name);
        let _ = write!(
            out,
            "{},\"title\":{},\"status\":\"{}\",\"duration\":",
            format_json_string_utf8(&full_name, Default::default()),
            format_json_string_utf8(t.name, Default::default()),
            status,
        );
        push_millis(out, t.elapsed_ns);
        out.extend_from_slice(b",\"failureMessages\":[");
        if t.status.basic_result() == Basic::Fail {
            // A result with no thrown error (a timeout, `.failing()` that passed) is
            // described by its status, in the words the JUnit reporter uses.
            let message: Vec<u8> =
                match (TestFailure::from_result(t.status, t.assertions), &t.failure) {
                    (Some(described), _) => {
                        let mut message = described.name;
                        message.extend_from_slice(b": ");
                        message.extend_from_slice(&described.message);
                        message
                    }
                    (None, Some(f)) if !f.body.is_empty() => f.body.clone(),
                    _ => b"Error: test failed".to_vec(),
                };
            let _ = write!(
                out,
                "{}",
                format_json_string_utf8(&message, Default::default())
            );
        }
        out.extend_from_slice(b"],\"location\":");
        match (t.line_number, t.column_number) {
            (line, column) if line > 0 && column > 0 => {
                let _ = write!(out, "{{\"line\":{line},\"column\":{column}}}");
            }
            _ => out.extend_from_slice(b"null"),
        }
        out.push(b'}');

        if reporter_host::is_running() {
            let mut event: Vec<u8> = Vec::with_capacity(entry.len() + current.path.len() + 80);
            let _ = write!(
                &mut event,
                "{{\"event\":\"testCaseResult\",\"path\":{},\"numPassingAsserts\":{},\"result\":",
                format_json_string_utf8(&current.path, Default::default()),
                t.assertions,
            );
            event.extend_from_slice(&entry);
            event.push(b'}');
            reporter_host::send(&event);
        }
        if !current.assertions.is_empty() {
            current.assertions.push(b',');
        }
        current.assertions.extend_from_slice(&entry);
    }

    /// Finishes the current file, if any, and writes the document to `outfile`
    /// or to stdout. Without `--reporter=json` the entries were only for the
    /// custom reporters, and there is no document.
    pub(crate) fn write(&mut self, outfile: Option<&[u8]>) {
        self.end_file(None);
        if self.writes_document {
            let mut contents: Vec<u8> = Vec::new();
            self.write_document(&mut contents);
            write_report(outfile, &contents);
        }
    }

    /// The whole document. As in Jest, a file that threw outside of its tests
    /// counts as a failed suite and a runtime-error suite, not as a failed test.
    fn write_document(&self, out: &mut Vec<u8>) {
        let files = &self.files;
        let mut passed_suites: u32 = 0;
        let mut failed_suites: u32 = 0;
        let mut skipped_suites: u32 = 0;
        let mut error_suites: u32 = 0;
        let mut tests = TestCounts::default();
        for file in files {
            tests.add(&file.counts);
            match file.status {
                FileStatus::Passed => passed_suites += 1,
                FileStatus::Failed => failed_suites += 1,
                FileStatus::Skipped => skipped_suites += 1,
                FileStatus::Error => {
                    failed_suites += 1;
                    error_suites += 1;
                }
            }
        }
        let total = tests.passed + tests.failed + tests.pending + tests.todo;
        let success = failed_suites == 0;

        let _ = write!(
            out,
            "{{\n  \"numTotalTestSuites\": {},\n  \"numPassedTestSuites\": {},\n  \"numFailedTestSuites\": {},\n  \"numPendingTestSuites\": {},\n  \"numRuntimeErrorTestSuites\": {},\n  \"numTotalTests\": {},\n  \"numPassedTests\": {},\n  \"numFailedTests\": {},\n  \"numPendingTests\": {},\n  \"numTodoTests\": {},\n  \"startTime\": {},\n  \"success\": {},\n  \"testResults\": [",
            files.len(),
            passed_suites,
            failed_suites,
            skipped_suites,
            error_suites,
            total,
            tests.passed,
            tests.failed,
            tests.pending,
            tests.todo,
            bun_core::start_time() / time::NS_PER_MS as i128,
            success,
        );
        for (i, file) in files.iter().enumerate() {
            out.extend_from_slice(if i == 0 { b"\n    " } else { b",\n    " });
            out.extend_from_slice(&file.json);
        }
        if !files.is_empty() {
            out.extend_from_slice(b"\n  ");
        }
        out.extend_from_slice(b"]\n}\n");
    }
}

/// `ns` as fractional milliseconds with at most three decimals.
fn push_millis(out: &mut Vec<u8>, ns: u64) {
    let micros = ns / time::NS_PER_US;
    let _ = write!(out, "{}", micros / 1000);
    let frac = micros % 1000;
    if frac > 0 {
        let mut digits = [b'0'; 3];
        digits[0] += (frac / 100) as u8;
        digits[1] += (frac / 10 % 10) as u8;
        digits[2] += (frac % 10) as u8;
        let mut len = 3;
        while digits[len - 1] == b'0' {
            len -= 1;
        }
        out.push(b'.');
        out.extend_from_slice(&digits[..len]);
    }
}

fn write_report(outfile: Option<&[u8]>, contents: &[u8]) {
    let Some(path) = outfile else {
        let _ = Output::writer().write_all(contents);
        Output::flush();
        return;
    };
    let path_z = bun_core::ZBox::from_bytes(path);
    let written = File::openat(Fd::cwd(), &path_z, O::WRONLY | O::CREAT | O::TRUNC, 0o664)
        .and_then(|file| file.write_all(contents));
    if let Err(err) = written {
        Output::err(
            crate::Error::JSONReportFailed,
            "Failed to write JSON report to {}\n{}",
            (BStr::new(path), err),
        );
    }
}
