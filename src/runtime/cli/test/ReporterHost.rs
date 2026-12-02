//! The custom reporters of `bun test`: `--reporter=<module>` and `reporters`
//! in bunfig.toml, modules with Jest's reporter interface.
//!
//! They run in a process of their own, the host: `bun -e` with
//! `reporter-host-entry.ts`, started by the process that owns the run before
//! the first test file is loaded. It is not the test process for the reasons
//! the host of `globalSetup` is not (`GlobalSetup.rs`): `--isolate` closes
//! every handle of the test process between two files, and `--parallel` runs
//! the files in workers. A reporter also has to be out of reach of what a
//! test file does to its own process: a mocked `node:fs`, fake timers, a
//! system time that is set.
//!
//! Two pipes connect the two (the protocol is at the top of
//! `reporter-host-entry.ts`). On the host's fd 4 this process writes what
//! happens in the run, one JSON document per line, from the records that
//! `JsonReporter` builds for `--reporter=json`. On its fd 3 the host answers
//! with one byte when its reporters are loaded and `onRunStart` has returned,
//! and with one more when the last of them has returned from `onRunComplete`.
//! When the events pipe ends without the event that ends a run (this process
//! died, a test ended it, `--watch` restarted it), the host tells the
//! reporters that the run was interrupted.
//!
//! The waits are blocking reads with no time limit, as in Jest: a reporter
//! may upload its report.

use std::io::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};

use bun_core::{Global, Output, pretty_errorln};
use bun_jsc::virtual_machine::VirtualMachine;
use bun_resolver::fs::FileSystem;
use bun_sys::{Fd, FdExt as _};

use super::global_setup::{replace_first, resolve_all, spawn_host};
use crate::cli::Command;

const ENTRY_SOURCE: &[u8] = include_bytes!("./reporter-host-entry.ts");

struct Host {
    #[cfg(unix)]
    pid: libc::pid_t,
    /// The read end of the pipe that is the host's fd 3.
    status: Fd,
    /// The write end of the pipe that is the host's fd 4.
    events: Fd,
    /// A write to `events` failed: the host is gone.
    is_gone: bool,
}

/// The host of this run, from its start until its reporters are done.
static HOST: bun_core::Mutex<Option<Host>> = bun_core::Mutex::new(None);
/// A reporter threw, reported an error of its own, or the host did not live to the end of the run.
static FAILED: AtomicBool = AtomicBool::new(false);
/// The run is ending before its last file: [`finish`] does not say that it completed.
static INTERRUPTED: AtomicBool = AtomicBool::new(false);

/// Whether this process reports a run to custom reporters: there are some,
/// and the run is this process's. A `--parallel` worker collects the records
/// for its coordinator, and the other two are as for `globalSetup`.
pub(crate) fn owns_run(ctx: &Command::ContextData) -> bool {
    !ctx.test_options.custom_reporters.is_empty()
        && !ctx.test_options.test_worker
        && !ctx.test_options.run_child
        && !crate::cli::run_compiled::is_requested(ctx)
}

/// Starts the host and returns once its reporters are constructed. `false`:
/// there is no host, and the reason is printed.
///
/// Call [`send`] for every event of the run after it, and [`finish`] when the
/// run is over. A process that exits without doing so closes the pipe, which
/// the host reads as an interrupted run.
pub(crate) fn spawn(ctx: &Command::ContextData, vm: &VirtualMachine, file_count: usize) -> bool {
    let options = &ctx.test_options;
    // Jest's `<rootDir>` is the directory that a module is resolved from here.
    let specifiers: Vec<Box<[u8]>> = (options.custom_reporters.iter())
        .map(
            |reporter| match reporter.specifier.strip_prefix(b"<rootDir>/") {
                Some(path) => [b"./", path].concat().into_boxed_slice(),
                None => reporter.specifier.clone(),
            },
        )
        .collect();
    let Some(paths) = resolve_all(vm, &specifiers, "reporter") else {
        pretty_errorln!(
            "<r><d>note:<r> the built-in reporters are 'junit', 'json' and 'dots'. Anything else is the module of a custom reporter, for example --reporter=./my-reporter.ts",
        );
        Output::flush();
        return false;
    };

    let mut config: Vec<u8> = b"{\"reporters\":[".to_vec();
    for (i, (path, reporter)) in paths.iter().zip(&options.custom_reporters).enumerate() {
        if i > 0 {
            config.push(b',');
        }
        let _ = write!(&mut config, "{{\"path\":{},\"options\":", json_string(path));
        config.extend_from_slice(&reporter.options_json);
        config.push(b'}');
    }
    let _ = write!(
        &mut config,
        "],\"numTotalTestSuites\":{},\"startTime\":{},\"rootDir\":{},\"bail\":{},\"ci\":{},\"collectCoverage\":{},\"coverageDirectory\":{},\"maxWorkers\":{},\"passWithNoTests\":{},\"testNamePattern\":{},\"testTimeout\":{},\"updateSnapshot\":\"{}\",\"watch\":{}}}",
        file_count,
        bun_core::start_time() / bun_core::time::NS_PER_MS as i128,
        json_string(FileSystem::get().top_level_dir()),
        options.bail,
        bun_core::ci_info::is_ci(),
        options.coverage.enabled,
        json_string(&options.coverage.reports_directory),
        options.parallel.max(1),
        options.pass_with_no_tests,
        match &options.test_filter_pattern {
            Some(pattern) => json_string(pattern).to_string(),
            None => "null".into(),
        },
        options.default_timeout_ms,
        // As in Jest, and as `bun test` treats a snapshot that is new.
        match (options.update_snapshots, bun_core::ci_info::is_ci()) {
            (true, _) => "all",
            (false, true) => "none",
            (false, false) => "new",
        },
        ctx.debug.hot_reload == bun_options_types::context::HotReload::Watch,
    );
    // One placeholder, so that no path is searched for another one. The
    // configuration is a string of the script that `JSON.parse` reads, so that
    // no key of the options is syntax.
    let config = json_string(&config).to_string();
    let code = replace_first(ENTRY_SOURCE, b"__REPORTER_HOST_CONFIG__", config.as_bytes());

    // What the host prints comes after what this process has printed so far.
    Output::flush();
    let Some(spawned) = spawn_host(ctx, vm, &code, "the process of the reporters") else {
        return false;
    };
    let mut host = Host {
        #[cfg(unix)]
        pid: spawned.pid,
        status: spawned.report,
        events: spawned.control,
        is_gone: false,
    };
    let status = host.read_status();
    if status != Some(b'R') {
        let ended = host.close_and_wait();
        // A host that answered has printed why a reporter did not load.
        if status.is_none() {
            print_error(
                "the process of the reporters ended before the reporters were loaded",
                ended,
            );
        }
        return false;
    }
    *HOST.lock() = Some(host);
    // For the ways out that do not end a run: `process.exit()` in a test, an
    // error before a file is loaded. The reporters still get to finish.
    Global::add_pre_exit_callback(finish_on_exit);
    true
}

/// Whether a host is running, and [`send`] has a reader.
pub(crate) fn is_running() -> bool {
    HOST.lock().is_some()
}

/// One event of the run: a JSON document without a line break in it.
pub(crate) fn send(event: &[u8]) {
    let mut host = HOST.lock();
    let Some(host) = host.as_mut() else {
        return;
    };
    host.write(event);
    host.write(b"\n");
}

/// Tells the host that the run is over and returns once its reporters are
/// done and it is gone. `false`, with the reason printed: a reporter failed,
/// or the host did not live that long. Does nothing, and is the answer of the
/// first call, when no host is running.
///
/// Call it after everything else that a run writes when it ends: the wait has
/// no time limit.
pub(crate) fn finish() -> bool {
    finish_with(!INTERRUPTED.load(Ordering::Relaxed))
}

/// The run ends now, before its last file: a signal stopped the workers of
/// `--parallel`. The reporters are told so when [`finish`] is called.
pub(crate) fn mark_interrupted() {
    INTERRUPTED.store(true, Ordering::Relaxed);
}

/// Whether the reporters of this run failed. A run that every test passed in fails with them.
pub(crate) fn has_failed() -> bool {
    FAILED.load(Ordering::Relaxed)
}

extern "C" fn finish_on_exit() {
    // Without the last event, the reporters are told that the run was interrupted.
    let _ = finish_with(false);
}

fn finish_with(completed: bool) -> bool {
    let mut slot = HOST.lock();
    let Some(mut host) = slot.take() else {
        return !has_failed();
    };
    Output::flush();
    if completed {
        host.write(b"{\"event\":\"runComplete\"}\n");
    }
    // The end of the events: the host answers once its reporters are done with the run.
    host.events.close();
    host.events = Fd::INVALID;
    let status = host.read_status();
    // After its last byte the host finishes what its reporters left running.
    let ended = host.close_and_wait();

    match status {
        // An error of what a reporter left running comes after the byte, with the exit code.
        Some(b'D') if has_exited_with_zero(ended) => return true,
        Some(b'D') => print_error("a reporter failed after the run was reported", ended),
        // The host has printed the error of the reporter.
        Some(b'F') => print_error("a reporter failed", None),
        _ => print_error(
            "the process of the reporters ended before the reporters were done",
            ended,
        ),
    }
    FAILED.store(true, Ordering::Relaxed);
    false
}

/// Also `true` where nothing waits for the host.
fn has_exited_with_zero(ended: Option<core::ffi::c_int>) -> bool {
    #[cfg(unix)]
    if let Some(status) = ended {
        return libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0;
    }
    let _ = ended;
    true
}

/// `ended` is the wait status of a host that ended without a word.
fn print_error(error: &str, ended: Option<core::ffi::c_int>) {
    match ended.and_then(super::global_setup::how_it_ended) {
        Some(how) => pretty_errorln!("<r><red>error<r><d>:<r> {} <d>({})<r>", error, how),
        None => pretty_errorln!("<r><red>error<r><d>:<r> {}", error),
    }
    Output::flush();
}

fn json_string(bytes: &[u8]) -> impl core::fmt::Display + '_ {
    bun_core::fmt::format_json_string_utf8(bytes, Default::default())
}

impl Host {
    /// All of `bytes`, unless the host is gone.
    fn write(&mut self, mut bytes: &[u8]) {
        while !self.is_gone && !bytes.is_empty() {
            match bun_sys::write(self.events, bytes) {
                Ok(written) => bytes = &bytes[written..],
                Err(err) if err.get_errno() == bun_sys::E::EINTR => {}
                Err(_) => self.is_gone = true,
            }
        }
    }

    /// Closes the pipes and waits for the host to end. Its wait status, where there is one to wait for.
    fn close_and_wait(self) -> Option<core::ffi::c_int> {
        if self.events != Fd::INVALID {
            self.events.close();
        }
        self.status.close();
        #[cfg(unix)]
        return super::global_setup::wait_for(self.pid);
        #[cfg(not(unix))]
        None
    }

    /// The next byte of the host. `None`: the pipe ended first, so the host is gone.
    fn read_status(&mut self) -> Option<u8> {
        let mut byte = [0u8; 1];
        loop {
            match bun_sys::read(self.status, &mut byte) {
                Ok(0) => return None,
                Ok(_) => return Some(byte[0]),
                Err(err) if err.get_errno() == bun_sys::E::EINTR => {}
                Err(_) => return None,
            }
        }
    }
}
