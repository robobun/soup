//! `sleep number[smhd]...`
//!
//! Waits without a process: the script's event loop wakes the command when it is due
//! (`Interpreter::arm_sleep_timer` for a JS thread, the loop of `init_and_run_impl` for
//! `bun run` and `bun exec`). The operands are those of GNU coreutils and the BSDs: seconds with
//! an optional fraction, a unit after the number, and several operands that add up. `infinity`
//! waits until the script is killed.

use bstr::BStr;
use bun_core::{Timespec, TimespecMockMode};
use core::cmp::Ordering;

use crate::shell::builtin::{Arg, BadFlag, Builtin, State};
use crate::shell::interpreter::{Interpreter, Node, NodeId};
use crate::shell::states::cmd::Exec;
use crate::shell::yield_::Yield;

const USAGE: &[u8] = b"usage: sleep number[smhd]...\n";

/// A wait that is longer than this has no deadline. It keeps `Timespec` far from an overflow.
const LONGEST_TIMED_SLEEP_SECONDS: f64 = 100.0 * 365.0 * 86400.0;

/// The `sleep` commands of a script that are waiting.
#[derive(Default)]
pub(crate) struct Sleepers {
    waiting: Vec<Sleeper>,
    /// The last `Sleeper::id` given out. A `NodeId` is used again, and this is not.
    last_id: u32,
}

struct Sleeper {
    /// `None` for `sleep infinity`: only a script that winds down ends it.
    deadline: Option<Timespec>,
    cmd: NodeId,
    id: u32,
}

impl Sleepers {
    pub(crate) fn is_empty(&self) -> bool {
        self.waiting.is_empty()
    }

    /// When the first of them is due. `None` when none has a deadline.
    pub(crate) fn next_deadline(&self) -> Option<Timespec> {
        let deadlines = self.waiting.iter().filter_map(|sleeper| sleeper.deadline);
        deadlines.min_by(Timespec::order)
    }

    /// Makes every one of them due, for a script that is winding down.
    pub(crate) fn expire(&mut self) {
        for sleeper in &mut self.waiting {
            sleeper.deadline = Some(Timespec::EPOCH);
        }
    }

    fn park(&mut self, cmd: NodeId, deadline: Option<Timespec>) -> u32 {
        self.last_id = self.last_id.wrapping_add(1);
        let id = self.last_id;
        self.waiting.push(Sleeper { deadline, cmd, id });
        id
    }

    /// The one that was due first of those that are due at `now`, or of all without a `now`.
    fn take(&mut self, now: Option<&Timespec>) -> Option<Sleeper> {
        let is_due = |sleeper: &Sleeper| match (now, &sleeper.deadline) {
            (None, _) => true,
            (Some(now), Some(deadline)) => !deadline.greater(now),
            (Some(_), None) => false,
        };
        let due = self.waiting.iter().enumerate().filter(|(_, it)| is_due(it));
        let (at, _) = due.min_by(|(_, a), (_, b)| a.order(b))?;
        Some(self.waiting.swap_remove(at))
    }
}

impl Sleeper {
    /// By deadline, then one without a deadline, and two of one deadline in the order of their start.
    fn order(&self, other: &Sleeper) -> Ordering {
        match (&self.deadline, &other.deadline) {
            (Some(a), Some(b)) => a.order(b),
            (a, b) => a.is_none().cmp(&b.is_none()),
        }
        .then_with(|| self.id.cmp(&other.id))
    }
}

pub(crate) fn start(interp: &mut Interpreter, cmd: NodeId, mut args: &[Arg]) -> Yield {
    match args {
        [end_of_options, rest @ ..] if end_of_options == b"--" => args = rest,
        [flag, ..] if flag.len() > 1 && flag[0] == b'-' => {
            return Builtin::fail_flag(interp, cmd, BadFlag::Illegal(&flag[1..]));
        }
        _ => {}
    }
    if args.is_empty() {
        return Builtin::fail_usage(interp, cmd, USAGE);
    }
    let mut seconds = 0.0;
    for arg in args {
        let Some(interval) = parse_interval(arg) else {
            let arg = BStr::new(arg);
            return Builtin::fail(interp, cmd, format_args!("invalid time interval '{arg}'\n"));
        };
        seconds += interval;
    }
    if seconds == 0.0 {
        return Builtin::done(interp, cmd, 0);
    }
    // A redirect from JavaScript runs script before the command starts, and that can stop it.
    if interp.stopping() {
        let exit_code = interp.killed_exit_code().unwrap_or(1);
        return Builtin::done(interp, cmd, exit_code);
    }

    let deadline = (seconds <= LONGEST_TIMED_SLEEP_SECONDS)
        .then(|| Timespec::now(TimespecMockMode::ForceRealTime).add_ms_float(seconds * 1000.0));
    let id = interp.sleepers.park(cmd, deadline);
    Builtin::of_mut(interp, cmd).state = State::Sleep { id };
    interp.sleep_parked();
    Yield::suspended()
}

/// `number[smhd]` in seconds. `None` for what GNU sleep refuses too: no number, a negative one.
fn parse_interval(arg: &[u8]) -> Option<f64> {
    // `strtod`, which reads the number for sleep(1), skips the space in front of it.
    let (number, seconds_per_unit) = match arg.trim_ascii_start() {
        [number @ .., b's'] => (number, 1.0),
        [number @ .., b'm'] => (number, 60.0),
        [number @ .., b'h'] => (number, 3600.0),
        [number @ .., b'd'] => (number, 86400.0),
        number => (number, 1.0),
    };
    // Also reads `inf` and `infinity`. A NaN is no number of seconds.
    let number = bun_core::fmt::parse_f64(number).filter(|number| *number >= 0.0)?;
    Some(number * seconds_per_unit)
}

/// Ends the next `sleep` that is due at `now`, or with no `now` the next one that waits.
/// `None` when there is none.
pub(crate) fn wake_next(interp: &mut Interpreter, now: Option<&Timespec>) -> Option<Yield> {
    loop {
        let Sleeper { cmd, id, .. } = interp.sleepers.take(now)?;
        // Only `wake_next` ends a parked `sleep`, so its node is there. The check costs one match.
        if is_parked(interp, cmd, id) {
            // A script that is winding down ends it early, as a signal ends the process.
            let exit_code = match interp.stopping() || interp.context_stopped() {
                true => interp.killed_exit_code().unwrap_or(1),
                false => 0,
            };
            return Some(Builtin::done(interp, cmd, exit_code));
        }
    }
}

fn is_parked(interp: &Interpreter, cmd: NodeId, id: u32) -> bool {
    let Node::Cmd(node) = interp.node(cmd) else {
        return false;
    };
    let Exec::Builtin(builtin) = &node.exec else {
        return false;
    };
    matches!(builtin.state, State::Sleep { id: parked } if parked == id)
}
