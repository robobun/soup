//! The interpreter for the shell language
//!
//! There are several constraints on the Bun shell language that make this
//! interpreter implementation unique:
//!
//! 1. We try to keep everything in the Bun process as much as possible for
//!    performance reasons and also to leverage Bun's existing IO/FS code
//! 2. We try to use non-blocking IO operations as much as possible so the
//!    shell does not block the main JS thread
//!
//! The idea is that this is a tree-walking interpreter — except instead of
//! iteratively walking the AST, we build a tree of state-machine nodes so we
//! can suspend/resume without blocking the main thread, driven in
//! continuation-passing style by `Yield::run`.
//!
//! ## NodeId arena
//!
//! A parent/child back-pointer tree would be borrow-checker hostile
//! (overlapping `&mut` of parent and child), so all state nodes live in a
//! flat `Vec<Node>` owned by the `Interpreter`. Nodes refer to each other
//! (and to their parent) by `NodeId` — a `u32` index. Dispatch is a single
//! hoisted `match` on the parent's tag (`Interpreter::child_done`), which
//! keeps the per-tick hot path inlined (see PORTING.md §Dispatch hot-path).
//!
//! State methods take `(&mut Interpreter, this: NodeId)` and look their
//! own data up via `interp.as_<state>(this)` / `interp.as_<state>_mut(this)`.

use bun_collections::VecExt;
use bun_core::{Timespec, TimespecMockMode};
use bun_event_loop::AnyTaskWithExtraContext::{AnyTaskWithExtraContext, MiniTask};
use bun_event_loop::BoxedTask;
use bun_event_loop::EventLoopTimer::{
    OwnedTimer, State as EventLoopTimerState, Tag as EventLoopTimerTag,
};
use bun_jsc::bindgen::{JsLocal, JsPayload as _, JsScope, JsWrapper};
use bun_jsc::{HasJsRef as _, JsRef};
use bun_ptr::{AliasableBox, RefPtr};
use core::cell::{Cell, RefCell};
use core::fmt;
use core::ptr::NonNull;
use std::rc::Rc;
use std::sync::atomic::Ordering;

use bun_sys::{self, Fd, File};

pub(crate) use crate::generated_bindgen::interpreter::js_ShellInterpreter as js;
use crate::shell::builtins::sleep::{self, Sleepers};
pub(crate) use crate::shell::env_map::EnvMap;
use crate::shell::io::IO;
use crate::shell::io_writer;
use crate::shell::ref_counted_str::RefCountedStr;
use crate::shell::states::assigns::Assigns;
use crate::shell::states::r#async::{Async, CaptureOwner};
use crate::shell::states::base::Base;
use crate::shell::states::binary::Binary;
pub(crate) use crate::shell::states::cmd::Cmd;
use crate::shell::states::cond_expr::CondExpr;
use crate::shell::states::expansion::Expansion;
use crate::shell::states::r#for::For;
use crate::shell::states::r#if::If;
use crate::shell::states::pipeline::Pipeline;
use crate::shell::states::script::Script;
use crate::shell::states::stmt::Stmt;
use crate::shell::states::subshell::Subshell;
use crate::shell::states::r#while::While;
use crate::shell::stdin_pipe::StdinPipe;
use crate::shell::subproc::ShellSubprocess;
use crate::shell::yield_::Yield;
use crate::shell::{EnvStr, ShellErr, ast};

bun_core::declare_scope!(SHELL, visible);

/// `log!("...")` — scoped debug logger for the shell interpreter. Expands to
/// nothing in release; the `SHELL` static is referenced by absolute path so
/// callers don't need it in scope.
#[macro_export]
macro_rules! shell_log {
    ($fmt:literal $(, $arg:expr)* $(,)?) => {{
        #[allow(unused_imports)]
        use $crate::shell::interpreter::SHELL;
        bun_core::scoped_log!(SHELL, $fmt $(, $arg)*);
    }};
}
pub(crate) use shell_log as log;

// ────────────────────────────────────────────────────────────────────────────
// NodeId arena
// ────────────────────────────────────────────────────────────────────────────

/// Index into `Interpreter::nodes`.
#[repr(transparent)]
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub(crate) struct NodeId(pub(crate) u32);

impl NodeId {
    /// Sentinel: "the parent is the Interpreter itself". The root `Script`
    /// node uses this. `Interpreter::child_done` special-cases it.
    pub(crate) const INTERPRETER: NodeId = NodeId(u32::MAX);
    /// Sentinel for "no node" (e.g. an `Option<NodeId>` packed as a plain id).
    pub(crate) const NONE: NodeId = NodeId(u32::MAX - 1);

    #[inline]
    pub(crate) fn idx(self) -> usize {
        self.0 as usize
    }
}

impl fmt::Display for NodeId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if *self == NodeId::INTERPRETER {
            write!(f, "Node(interp)")
        } else {
            write!(f, "Node#{}", self.0)
        }
    }
}

/// One slot in the interpreter's state arena. All state structs
/// live as enum variants in a single `Vec<Node>` so the only outstanding
/// borrow at any time is `&mut Interpreter`.
pub(crate) enum Node<'a> {
    /// Freed slot, available for reuse by `alloc_node`. Stores the next free slot, or `NodeId::NONE`.
    Free(NodeId),
    Script(Script<'a>),
    Stmt(Stmt<'a>),
    Binary(Binary<'a>),
    Pipeline(Pipeline<'a>),
    Cmd(Cmd<'a>),
    Assigns(Assigns<'a>),
    Expansion(Expansion<'a>),
    If(If<'a>),
    For(For<'a>),
    While(While<'a>),
    CondExpr(CondExpr<'a>),
    Async(Async<'a>),
    Subshell(Subshell<'a>),
}

impl Node<'_> {
    pub(crate) fn kind(&self) -> StateKind {
        match self {
            Node::Free(_) => StateKind::Free,
            Node::Script(_) => StateKind::Script,
            Node::Stmt(_) => StateKind::Stmt,
            Node::Binary(_) => StateKind::Binary,
            Node::Pipeline(_) => StateKind::Pipeline,
            Node::Cmd(_) => StateKind::Cmd,
            Node::Assigns(_) => StateKind::Assign,
            Node::Expansion(_) => StateKind::Expansion,
            Node::If(_) => StateKind::IfClause,
            Node::For(_) => StateKind::ForClause,
            Node::While(_) => StateKind::WhileClause,
            Node::CondExpr(_) => StateKind::Condexpr,
            Node::Async(_) => StateKind::Async,
            Node::Subshell(_) => StateKind::Subshell,
        }
    }

    /// Every state struct embeds a `Base` header at a known field; this is the
    /// hoisted accessor.
    pub(crate) fn base(&self) -> Option<&Base> {
        match self {
            Node::Free(_) => None,
            Node::Script(s) => Some(&s.base),
            Node::Stmt(s) => Some(&s.base),
            Node::Binary(s) => Some(&s.base),
            Node::Pipeline(s) => Some(&s.base),
            Node::Cmd(s) => Some(&s.base),
            Node::Assigns(s) => Some(&s.base),
            Node::Expansion(s) => Some(&s.base),
            Node::If(s) => Some(&s.base),
            Node::For(s) => Some(&s.base),
            Node::While(s) => Some(&s.base),
            Node::CondExpr(s) => Some(&s.base),
            Node::Async(s) => Some(&s.base),
            Node::Subshell(s) => Some(&s.base),
        }
    }

    fn base_mut(&mut self) -> Option<&mut Base> {
        match self {
            Node::Free(_) => None,
            Node::Script(s) => Some(&mut s.base),
            Node::Stmt(s) => Some(&mut s.base),
            Node::Binary(s) => Some(&mut s.base),
            Node::Pipeline(s) => Some(&mut s.base),
            Node::Cmd(s) => Some(&mut s.base),
            Node::Assigns(s) => Some(&mut s.base),
            Node::Expansion(s) => Some(&mut s.base),
            Node::If(s) => Some(&mut s.base),
            Node::For(s) => Some(&mut s.base),
            Node::While(s) => Some(&mut s.base),
            Node::CondExpr(s) => Some(&mut s.base),
            Node::Async(s) => Some(&mut s.base),
            Node::Subshell(s) => Some(&mut s.base),
        }
    }
}

/// Generate `Interpreter::as_<kind>{,_mut}` typed accessors. These panic on
/// tag mismatch.
macro_rules! node_accessors {
    ($($variant:ident => $ty:ident, $get:ident, $get_mut:ident);* $(;)?) => {
        impl<'a> Node<'a> {
            $(
                #[inline]
                #[track_caller]
                pub(crate) fn $get_mut(&mut self) -> &mut $ty<'a> {
                    match self {
                        Node::$variant(v) => v,
                        other => panic!(
                            concat!("expected Node::", stringify!($variant), ", got {:?}"),
                            other.kind()
                        ),
                    }
                }
            )*
        }

        impl<'a> Interpreter<'a> {
            $(
                #[inline]
                #[track_caller]
                pub(crate) fn $get(&self, id: NodeId) -> &$ty<'a> {
                    match &self.nodes[id.idx()] {
                        Node::$variant(v) => v,
                        other => panic!(
                            concat!("expected Node::", stringify!($variant), " at {}, got {:?}"),
                            id, other.kind()
                        ),
                    }
                }
                #[inline]
                #[track_caller]
                pub(crate) fn $get_mut(&mut self, id: NodeId) -> &mut $ty<'a> {
                    self.nodes[id.idx()].$get_mut()
                }
            )*
        }
    };
}

node_accessors! {
    Script    => Script,    as_script,    as_script_mut;
    Stmt      => Stmt,      as_stmt,      as_stmt_mut;
    Binary    => Binary,    as_binary,    as_binary_mut;
    Pipeline  => Pipeline,  as_pipeline,  as_pipeline_mut;
    Cmd       => Cmd,       as_cmd,       as_cmd_mut;
    Assigns   => Assigns,   as_assigns,   as_assigns_mut;
    Expansion => Expansion, as_expansion, as_expansion_mut;
    If        => If,        as_if,        as_if_mut;
    For       => For,       as_for,       as_for_mut;
    While     => While,     as_while,     as_while_mut;
    CondExpr  => CondExpr,  as_condexpr,  as_condexpr_mut;
    Async     => Async,     as_async,     as_async_mut;
    Subshell  => Subshell,  as_subshell,  as_subshell_mut;
}

// ────────────────────────────────────────────────────────────────────────────
// Small types
// ────────────────────────────────────────────────────────────────────────────

pub(crate) type ExitCode = u16;

#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Eq, Debug, strum::IntoStaticStr)]
pub enum StateKind {
    Free,
    Script,
    Stmt,
    Assign,
    Cmd,
    Binary,
    Pipeline,
    Expansion,
    IfClause,
    ForClause,
    WhileClause,
    Condexpr,
    Async,
    Subshell,
}

/// The global, the shell promise's `reject` function and the error to call it with. Kept on the stack, where the GC sees it.
pub(crate) type Rejection<'a> = (
    &'a crate::jsc::JSGlobalObject,
    crate::jsc::JSValue,
    crate::jsc::JSValue,
);

// ────────────────────────────────────────────────────────────────────────────
// Interpreter
// ────────────────────────────────────────────────────────────────────────────

/// This interpreter works by basically turning the AST into a state machine so
/// that execution can be suspended and resumed to support async.
pub(crate) struct Interpreter<'a> {
    /// Flat arena of state-machine nodes. Indices are `NodeId`s; freed slots
    /// are recycled via `free_head`.
    pub(crate) nodes: Vec<Node<'a>>,
    free_head: NodeId,

    root_io: IO,
    pub(crate) envs: ShellExecEnvs<'a>,

    event_loop: EventLoopHandle,
    /// The `ShellInterpreter` that owns this. `None` until `run_script`.
    owner: Option<ShellInterpreterPtr>,
    /// Copy of `ShellInterpreter::context`.
    context: Option<bun_jsc::ContextId>,

    /// Background jobs (`list &`) that have not ended. The script ends after the last one.
    jobs_running: u32,
    /// One entry for each env whose jobs are still running.
    job_scopes: Vec<JobScope>,
    /// The last `ShellExecEnv::job_scope` given out. None is used twice.
    last_job_scope: u32,
    pub(crate) loop_rounds: LoopRounds,
    pub(crate) sleepers: Sleepers,

    /// Set by [`ShellInterpreter::take_failure`].
    failed: bool,
    /// Set by the first [`ShellInterpreter::kill`]: the script winds down and exits
    /// with 128 + this signal.
    pub(crate) killed_by: Option<bun_sys::SignalCode>,
    /// Set when the root `Script` finishes.
    exit_code: Option<ExitCode>,

    pub(crate) var_argv: VarArgv,

    /// Declared last: `'a` borrows its arena.
    args: ShellArgs<'a>,
}

/// What runs the script.
enum Host<'a> {
    Js(&'a crate::jsc::JSGlobalObject),
    Cli {
        mini: &'static bun_event_loop::MiniEventLoop::MiniEventLoop,
        ctx: &'a mut bun_options_types::context::ContextData,
    },
}

#[derive(Default)]
pub(crate) struct LoopRounds {
    /// Rounds that the loops of the script, nested ones included, ran since one of them last
    /// gave the event loop a turn.
    since_yield: u32,
    /// A loop asked for the event loop's turn since the last `job_start_begins`.
    yielded_in_job_start: bool,
}

impl LoopRounds {
    /// Counts a round of a loop. True when the loop has to give the event loop a turn first
    /// (`ShellLoopYieldTask`). A round of builtins costs a few microseconds, so this keeps the
    /// thread for a millisecond or less at a time.
    pub(crate) fn should_yield(&mut self) -> bool {
        const ROUNDS_PER_YIELD: u32 = 128;
        if self.since_yield >= ROUNDS_PER_YIELD {
            self.since_yield = 0;
            self.yielded_in_job_start = true;
            return true;
        }
        self.since_yield += 1;
        false
    }

    /// A job starts on the thread of the statement that launches it (`Yield::Job`).
    pub(crate) fn job_start_begins(&mut self) {
        self.yielded_in_job_start = false;
    }

    /// The job waits for something and its launcher goes on. If that something is the event
    /// loop's turn that a loop of the job asked for, a loop around the launcher asks for one at
    /// its next round too: otherwise a loop that launches loops would never give the thread up.
    pub(crate) fn job_start_ends(&mut self) {
        if core::mem::take(&mut self.yielded_in_job_start) {
            self.since_yield = u32::MAX;
        }
    }

    /// The event loop had its turn and the loop that asked for it goes on. The count starts
    /// again here as well: another loop of the same pipeline can have filled it in the meantime,
    /// and the resumed loop would wait once more for every time that happens.
    pub(crate) fn resumed(&mut self) {
        self.since_yield = 0;
    }
}

/// Source of the values of `$N`.
pub(crate) enum VarArgv {
    Vm {
        /// Lazily-populated UTF-8 cache of a Worker's argv.
        args_utf8: Vec<bun_core::Utf8Bytes<'static>>,
    },
    /// `bun run` CLI context on the mini event loop.
    Command(NonNull<bun_options_types::context::ContextData>),
}

/// Back-pointer for I/O callbacks and tasks. Dangles once the interpreter is dropped.
#[derive(Clone, Copy)]
pub(crate) struct ShellInterpreterPtr(NonNull<ShellInterpreter>);

impl ShellInterpreterPtr {
    pub(crate) fn new(interp: &ShellInterpreter) -> Self {
        Self(NonNull::from(interp))
    }

    /// SAFETY: the interpreter outlives `'a`, and the caller runs on the thread of the interpreter.
    pub(crate) unsafe fn get<'a>(self) -> &'a ShellInterpreter {
        // SAFETY: fn contract.
        unsafe { self.0.as_ref() }
    }
}

/// Payload of the JS class. I/O events and tasks point here.
pub(crate) struct ShellInterpreter {
    /// `None` after `drop_interp`. Re-entrant calls run from [`Yield::run`], outside the borrow.
    interp: RefCell<Option<Interpreter<'static>>>,

    pub(crate) event_loop: EventLoopHandle,

    keep_alive: bun_io::JsKeepAlive,
    /// Due when the first of `Interpreter::sleepers` is. Only the event loop of a JS thread has
    /// timers, so on the mini event loop it is never armed.
    pub(crate) sleep_timer: OwnedTimer,
    /// Armed while a `sleep` waits in the script of a `Bun.ModuleGraph`: it ends with the graph,
    /// as a child process does.
    abort_handle: bun_jsc::AbortHandleOf<Self>,
    /// The `Bun.ModuleGraph` context whose script started this (`run_from_js`), if any. Every
    /// child the script spawns belongs to it, and once it stops the script runs no further.
    pub(crate) context: Cell<Option<bun_jsc::ContextId>>,

    /// `None` on the mini event loop.
    global_this: Option<crate::jsc::GlobalRef>,

    quiet: bool,
    /// What [`ShellInterpreter::kill`] sends when JS names no signal (`.killSignal()`).
    default_kill_signal: bun_sys::SignalCode,
    /// Set by `run_from_js`.
    started: Cell<bool>,
    /// Set by `finish`.
    exit_code: Cell<Option<ExitCode>>,
    /// The JS wrapper. Strong from `run_from_js` until `finish` has settled the promise.
    pub(crate) this_value: JsRef,
    pub(crate) estimated_size_for_gc: usize,
}

bun_jsc::impl_abort_handle_owner!(ShellInterpreter, abort_handle, |this, cause| {
    // A VM that is torn down takes its timers with it.
    if !matches!(
        cause,
        bun_jsc::AbortCause::ContextStopped(bun_jsc::StopReason::VmTeardown)
    ) {
        // SAFETY: trait contract: `this` is live.
        unsafe { (*this).expire_sleepers() };
    }
});

// ────────────────────────────────────────────────────────────────────────────
// Construction / standalone-exec entrypoints
// ────────────────────────────────────────────────────────────────────────────

impl ShellArgs<'static> {
    pub(crate) fn try_new<E>(
        build: impl for<'a> FnOnce(&'a bun_alloc::Arena) -> Result<ast::Script<'a>, E>,
    ) -> Result<Self, E> {
        let this = ShellArgs(AliasableBox::new(ShellArgsInner {
            script_ast: Cell::new(ast::Script { stmts: &[] }),
            __arena: bun_alloc::Arena::new(),
        }));
        // SAFETY: the arena is boxed and dropped last. `build` and `with_mut` are generic over `'a`,
        // so only `script_ast` and the owning `Interpreter` can store a borrow.
        let arena = unsafe { bun_ptr::detach_lifetime_ref(&this.0.__arena) };
        this.0.script_ast.set(build(arena)?);
        Ok(this)
    }

    /// Reports the arena's `allocated_bytes()` (a superset — tokens + strpool
    /// + AST nodes). This is for GC `estimatedSize` reporting only, where
    /// over-approximation is preferable to a tree walk.
    pub(crate) fn memory_cost(&self) -> usize {
        core::mem::size_of::<ShellArgsInner>() + self.0.__arena.allocated_bytes()
    }
}

/// Only used by the construction path (`ShellInterpreter::init`).
pub(crate) type ShellResult<T> = Result<T, ShellErr>;

impl Interpreter<'_> {
    /// Lex `src` (ASCII or Unicode), build a `Parser`, and return the root
    /// `ast::Script`. Tokens and AST nodes are bump-allocated into `arena`.
    ///
    /// On lex error, `out_lex_err` is populated and `ParseError::Lex` returned
    /// so the caller can `combineErrors()` for diagnostics; on parse error
    /// `out_parse_err` is populated likewise.
    pub(crate) fn parse<'a>(
        arena: &'a bun_alloc::Arena,
        src: &[u8],
        jsobjs_len: u32,
        jsstrings_to_escape: &[bun_core::String],
        out_parser: &mut Option<bun_shell_parser::Parser<'a>>,
        out_lex_result: &mut Option<bun_shell_parser::LexResult<'a>>,
    ) -> crate::Result<bun_shell_parser::ast::Script<'a>> {
        use crate::shell::shell_body::{LexerAscii, LexerUnicode, ParseError, Parser};
        let lex_result = if bun_core::is_all_ascii(src) {
            let mut lexer = LexerAscii::new(arena, src, jsstrings_to_escape, jsobjs_len);
            lexer.lex().map_err(crate::Error::from)?;
            lexer.get_result()
        } else {
            let mut lexer = LexerUnicode::new(arena, src, jsstrings_to_escape, jsobjs_len);
            lexer.lex().map_err(crate::Error::from)?;
            lexer.get_result()
        };
        if !lex_result.errors.is_empty() {
            *out_lex_result = Some(lex_result);
            return Err(ParseError::Lex.into());
        }
        Ok(out_parser.insert(Parser::new(arena, lex_result)).parse()?)
    }
}

impl ShellInterpreter {
    /// Builds the root `ShellExecEnv` (cwd from `getcwd()`, cwd_fd from `open(O_DIRECTORY)`),
    /// and dups stdin into an `IOReader`.
    /// stdout/stderr stay `.pipe` here — `setup_io_before_run()` (called from
    /// `run()`) upgrades them to real `IOWriter`s unless `quiet` was set.
    ///
    /// On success the returned interpreter owns `shargs`; on error `shargs` is
    /// dropped.
    ///
    /// Note: `allocator` parameter dropped (always global mimalloc).
    // `ShellErr` is the shared shell-wide error type defined in `shell_body.rs`;
    // boxing it here would change `pub fn` signatures across every
    // `?`-propagating shell caller.
    #[allow(clippy::result_large_err)]
    fn init(
        host: Host<'_>,
        shargs: ShellArgs<'static>,
        export_env: EnvMap<'static>,
        cwd_: Option<&[u8]>,
    ) -> ShellResult<ShellInterpreter> {
        let (event_loop, var_argv) = match host {
            Host::Js(global) => {
                // bun_vm() returns the live thread-local VM for a Bun-owned global; that
                // pointer is the live `jsc::EventLoop` `EventLoopHandle::init` expects.
                let event_loop = EventLoopHandle::init(global.bun_vm().event_loop_ptr());
                let var_argv = VarArgv::Vm {
                    args_utf8: Vec::new(),
                };
                (event_loop, var_argv)
            }
            Host::Cli { mini, ctx } => (
                EventLoopHandle::init_mini(mini),
                VarArgv::Command(NonNull::from(ctx)),
            ),
        };

        // ── cwd / cwd_fd ───────────────────────────────────────────────────
        // Hoisted PathBuffer so the error's borrowed `.path` stays valid until
        // we've converted it to an owned `ShellErr`. Heap-pooled (not stack) —
        // on Windows `MAX_PATH_BYTES` is ~96 KiB and `init` runs from
        // JS-triggered paths that may already be deep on the stack.
        let mut pathbuf = bun_paths::path_buffer_pool::get();
        let cwd_z = match bun_sys::getcwd_z(&mut pathbuf) {
            Ok(cwd) => cwd,
            Err(e) => return Err(ShellErr::new_sys(&e)),
        };

        let cwd_fd = match bun_sys::open(cwd_z, bun_sys::O::DIRECTORY | bun_sys::O::RDONLY, 0) {
            Ok(fd) => OwnedFd(fd),
            Err(e) => return Err(ShellErr::new_sys(&e)),
        };

        let cwd = RefCountedStr::init(cwd_z.as_bytes().into());

        // ── stdin ──────────────────────────────────────────────────────────
        log!("Duping stdin");
        let stdin_fd_res = if bun_core::output::stdio::is_stdin_null() {
            File::open(NULL_DEVICE, bun_sys::O::RDONLY, 0)
        } else {
            bun_sys::dup(Fd::stdin()).map(File::from_fd)
        };
        let stdin_fd = match stdin_fd_res {
            Ok(fd) => fd,
            Err(e) => return Err(ShellErr::new_sys(&e)),
        };

        let stdin_reader = IOReader::init(stdin_fd, event_loop, None);

        // ── assemble ───────────────────────────────────────────────────────
        let interpreter = ShellInterpreter {
            interp: RefCell::new(Some(Interpreter {
                nodes: Vec::new(),
                free_head: NodeId::NONE,
                root_io: IO {
                    stdin: crate::shell::io::InKind::Fd(stdin_reader),
                    // `setup_io_before_run()` upgrades these to IOWriters if `!quiet`.
                    stdout: crate::shell::io::OutKind::Pipe(EnvId::ROOT),
                    stderr: crate::shell::io::OutKind::Pipe(EnvId::ROOT),
                },
                envs: ShellExecEnvs {
                    owned: Vec::new(),
                    root: ShellExecEnv {
                        buffered_stdout: Vec::new(),
                        buffered_stderr: Vec::new(),
                        shell_env: EnvMap::init(),
                        cmd_local_env: EnvMap::init(),
                        export_env,
                        __prev_cwd: cwd.clone(),
                        __cwd: cwd,
                        cwd_fd,
                        loop_depth: 0,
                        loop_jump: None,
                        background: false,
                        job_scope: 0,
                        capture_holds: 0,
                    },
                },
                event_loop,
                owner: None,
                context: None,
                jobs_running: 0,
                job_scopes: Vec::new(),
                last_job_scope: 0,
                loop_rounds: LoopRounds::default(),
                sleepers: Sleepers::default(),
                failed: false,
                killed_by: None,
                // `job_done` finishes the script only after `on_root_child_done` sets `exit_code`.
                exit_code: None,
                var_argv,
                args: shargs,
            })),
            event_loop,
            keep_alive: bun_io::JsKeepAlive::default(),
            sleep_timer: OwnedTimer::init_paused(EventLoopTimerTag::ShellSleep),
            abort_handle: bun_jsc::AbortHandle::for_owner::<ShellInterpreter>(),
            context: Cell::new(None),
            global_this: None,
            quiet: false,
            default_kill_signal: bun_sys::SignalCode::DEFAULT,
            started: Cell::new(false),
            exit_code: Cell::new(None),
            this_value: JsRef::empty(),
            estimated_size_for_gc: 0,
        };

        // ── optional cwd override ───────────────────────────────────────────
        if let Some(c) = cwd_ {
            if let Err(e) = interpreter.with_mut(|interp| interp.envs.root.change_cwd_impl(c, true))
            {
                return Err(ShellErr::new_sys(&e));
            }
        }

        Ok(interpreter)
    }
}

impl Interpreter<'_> {
    /// Standalone-shell entrypoint for `bun <file>.sh`: parse `src` (already
    /// read by the caller), construct an interpreter on a `MiniEventLoop`,
    /// drive it to completion, and return the exit code. Differs from
    /// `init_and_run_from_source` only in the parse-error diagnostic wording
    /// ("Failed to run <basename>" vs "Failed to run script <name>") and in
    /// not bumping `standalone_shell` analytics.
    pub(crate) fn init_and_run_from_file(
        ctx: &mut bun_options_types::context::ContextData,
        env_loader: &bun_dotenv::Loader,
        path: &[u8],
        src: &[u8],
    ) -> crate::Result<ExitCode> {
        Self::init_and_run_impl(ctx, env_loader, bun_paths::basename(path), src, None, false)
    }

    /// Standalone-shell entrypoint for `bun run <script>` / `bun exec` when
    /// `--shell=bun`: parse `src`, construct an interpreter on a
    /// `MiniEventLoop`, drive it to completion via `mini.tick()`, and return
    /// the script's exit code. `path_for_errors` is only used in diagnostics.
    ///
    /// On any init/parse/run error this prints to stderr and `exit(1)`s
    /// directly; the `Result` only carries lexer/parser errors that escaped
    /// without a diagnostic.
    pub(crate) fn init_and_run_from_source(
        ctx: &mut bun_options_types::context::ContextData,
        env_loader: &bun_dotenv::Loader,
        path_for_errors: &[u8],
        src: &[u8],
        cwd: Option<&[u8]>,
    ) -> crate::Result<ExitCode> {
        Self::init_and_run_impl(ctx, env_loader, path_for_errors, src, cwd, true)
    }

    /// Shared body for `init_and_run_from_file` / `init_and_run_from_source`.
    /// `from_source` gates the analytics bump and the extra "script " word in
    /// the parse-error diagnostic — the only two behavioural deltas between
    /// the two entrypoints.
    fn init_and_run_impl(
        ctx: &mut bun_options_types::context::ContextData,
        env_loader: &bun_dotenv::Loader,
        label: &[u8],
        src: &[u8],
        cwd: Option<&[u8]>,
        from_source: bool,
    ) -> crate::Result<ExitCode> {
        if from_source {
            bun_analytics::features::standalone_shell.fetch_add(1, Ordering::Relaxed);
        }
        // We are the script's shell (`bun run <script>`, `bun exec`, `bun x.sh`).
        bun_spawn::ctrl_c::install();

        // ── parse ──────────────────────────────────────────────────────────
        let shargs = ShellArgs::try_new(|arena| {
            let mut out_parser: Option<bun_shell_parser::Parser<'_>> = None;
            let mut out_lex_result: Option<bun_shell_parser::LexResult<'_>> = None;
            match Self::parse(arena, src, 0, &[], &mut out_parser, &mut out_lex_result) {
                Ok(s) => Ok(s),
                Err(err) => {
                    let what = if from_source { "script " } else { "" };
                    let errstr: &[u8] = if let Some(lex) = out_lex_result.as_ref() {
                        lex.combine_errors(arena)
                    } else if let Some(p) = out_parser.as_mut() {
                        p.combine_errors()
                    } else {
                        return Err(err);
                    };
                    bun_core::pretty_errorln!(
                        "<r><red>error<r>: Failed to run {}<b>{}<r>: <b>{}<r>",
                        what,
                        bstr::BStr::new(label),
                        bstr::BStr::new(errstr),
                    );
                    bun_core::Global::exit(1);
                }
            }
        })?;

        // ── init ───────────────────────────────────────────────────────────
        let mini = bun_event_loop::MiniEventLoop::init_global();
        // SAFETY: `env_loader` is borrowed until this function returns, and `interp`, which owns every
        // borrow of its strings, is dropped by then.
        let env_loader = unsafe { bun_ptr::detach_lifetime_ref(env_loader) };
        let mut export_env = EnvMap::init_with_capacity(env_loader.map.map.count());
        for (key, value) in env_loader.map.map.iter() {
            export_env.insert(EnvStr::Slice(key), EnvStr::Slice(&value.value));
        }
        // Boxed: `run` hands out its address.
        let interp = match ShellInterpreter::init(Host::Cli { mini, ctx }, shargs, export_env, cwd)
        {
            Ok(i) => Box::new(i),
            Err(e) => e.throw_mini(),
        };

        // ── run ────────────────────────────────────────────────────────────
        if let Err(e) = interp.run() {
            let name = e.name();
            drop(interp);
            bun_core::output::err(
                name,
                bun_core::pretty_str!(stderr, "Failed to run script <b>{}<r>"),
                (bstr::BStr::new(label),),
            );
            bun_core::Global::exit(1);
        }

        // ── tick until done ────────────────────────────────────────────────
        loop {
            if let Some(exit_code) = interp.exit_code.get() {
                return Ok(exit_code);
            }
            match interp.with_mut(|interp| interp.sleepers.next_deadline()) {
                None => mini.tick_once(core::ptr::null_mut()),
                // This loop has no timers: it waits for an event until a `sleep` is due at most.
                Some(deadline) => {
                    let now = Timespec::now(TimespecMockMode::ForceRealTime);
                    let left = match deadline.greater(&now) {
                        true => deadline.duration(&now),
                        false => Timespec::EPOCH,
                    };
                    mini.tick_once_with_timeout(core::ptr::null_mut(), &left);
                    interp.wake_sleepers(Some(&Timespec::now(TimespecMockMode::ForceRealTime)));
                }
            }
            // `tick_once` doesn't poll while a task is queued, and `yes` queues itself again.
            if mini.has_tasks() {
                mini.loop_.tick_without_idle();
            }
        }
    }
}

// ──────────────────────────────────────────────────────────────────────────
// shell_state_dispatch! — single source of truth for the StateKind→handler
// table: each row declares `Variant [=> HandlerType]` once and the macro
// emits `child_done`, `next_node`, and `start_node`. Same precedent as
// `shell_builtins!` (Builtin.rs).
//
// PERF: expands to literal `match` arms — direct calls per arm so LLVM
// inlines the hot states (Stmt/Pipeline/Cmd). No vtable, no extra
// indirection.
//
// Invoked once, inside `impl Interpreter` below. `deinit_node` is kept
// hand-rolled for now (irregular Async/Free arms) — see the NOTE there.
macro_rules! shell_state_dispatch {
    // ── internal: tt-munch rows into normalized `(Variant, Handler)` pairs ──
    (@norm [$($done:tt)*] $v:ident => $h:ident , $($rest:tt)*) => {
        shell_state_dispatch!(@norm [$($done)* ($v, $h)] $($rest)*);
    };
    (@norm [$($done:tt)*] $v:ident , $($rest:tt)*) => {
        shell_state_dispatch!(@norm [$($done)* ($v, $v)] $($rest)*);
    };
    // ── internal: emit the three dispatch fns from the normalized table ──
    (@norm [ $( ($v:ident, $h:ident) )+ ]) => {
        /// Signal to `parent` that `child` finished with `exit_code`. This is the
        /// single hoisted `match` dispatching on the parent's state tag.
        pub(crate) fn child_done(&mut self, parent: NodeId, child: NodeId, exit_code: ExitCode) -> Yield {
            self.propagate_interrupt(parent, child);
            if parent == NodeId::INTERPRETER {
                return self.on_root_child_done(child, exit_code);
            }
            match self.nodes[parent.idx()].kind() {
                $( StateKind::$v => $h::child_done(self, parent, child, exit_code), )+
                StateKind::Free => unreachable!("child_done on freed {}", parent),
            }
        }

        /// Advance node `id` by one step. The trampoline (`Yield::run`) calls
        /// this; replaces the per-variant `&mut State` dispatch in Yield.
        pub(crate) fn next_node(&mut self, id: NodeId) -> Yield {
            match self.nodes[id.idx()].kind() {
                $( StateKind::$v => $h::next(self, id), )+
                StateKind::Free => unreachable!("next on freed {}", id),
            }
        }

        /// Start node `id`. Most states return `Yield::<Kind>(id)` immediately;
        /// the trampoline then calls `next_node`.
        pub(crate) fn start_node(&mut self, id: NodeId) -> Yield {
            match self.nodes[id.idx()].kind() {
                $( StateKind::$v => $h::start(self, id), )+
                StateKind::Free => unreachable!("start on freed {}", id),
            }
        }
    };
    // ── public entry (first token must be an ident, so `@norm` recursion never lands here) ──
    ( $first:ident $($rest:tt)* ) => {
        shell_state_dispatch!(@norm [] $first $($rest)*);
    };
}

impl<'a> Interpreter<'a> {
    pub(crate) fn owner(&self) -> ShellInterpreterPtr {
        self.owner.expect("set by run_script")
    }

    /// Has the event loop of a JS thread call `ShellInterpreter::on_sleep_timer` when the first
    /// `sleep` is due. The loop of `init_and_run_impl` reads that deadline itself.
    pub(crate) fn arm_sleep_timer(&self) {
        if !matches!(self.event_loop, EventLoopHandle::Js { .. }) {
            return;
        }
        // SAFETY: the owner is live while its script runs, and this is its thread.
        let owner = unsafe { self.owner().get() };
        match self.sleepers.next_deadline() {
            Some(deadline) => {
                let timer = &owner.sleep_timer;
                let is_armed_for_it = timer.state.get() == EventLoopTimerState::ACTIVE
                    && timer.next.get() == deadline;
                if !is_armed_for_it {
                    crate::jsc_hooks::timer_all()
                        .update(OwnedTimer::node(&raw const owner.sleep_timer), &deadline);
                }
            }
            None => owner.sleep_timer.disarm(),
        }
        if self.sleepers.is_empty() {
            owner.abort_handle.disarm();
        }
    }

    /// A `sleep` waits from here on: the timer is armed for it, and in the script of a
    /// `Bun.ModuleGraph` the graph is told to end it when it is disposed.
    pub(crate) fn sleep_parked(&self) {
        self.arm_sleep_timer();
        if let Some(id) = self.context
            && let Some(context) = bun_jsc::virtual_machine::VirtualMachine::get().graph_context(id)
        {
            // SAFETY: a script with a context runs on a JS thread. Its owner is the payload of
            // a JS wrapper, which does not move, and the handle is disarmed when it drops.
            unsafe { bun_jsc::AbortHandle::arm_owner(self.owner().0.as_ptr(), context) };
        }
    }

    pub(crate) fn init_reader(&self, file: File) -> Rc<IOReader> {
        IOReader::init(file, self.event_loop, self.owner)
    }

    pub(crate) fn init_exclusive_reader(&self, file: File) -> Rc<IOReader> {
        IOReader::init_exclusive(file, self.event_loop, self.owner)
    }

    pub(crate) fn init_writer(&self, file: File, flags: io_writer::Flags) -> Rc<IOWriter> {
        IOWriter::init(file, flags, self.event_loop, self.owner(), None)
    }

    pub(crate) fn enqueue_task_after_yield<T: BoxedTask + MiniTask>(
        &self,
        task: Box<T>,
        node: impl FnOnce(&mut T) -> &mut AnyTaskWithExtraContext,
    ) {
        match self.event_loop {
            // Next loop iteration, after I/O has had a turn.
            EventLoopHandle::Js { owner } => {
                owner.enqueue_task_after_yield(bun_jsc::Task::from_boxed(task))
            }
            EventLoopHandle::Mini(mini) => mini.inbox.post_intrusive(task, node),
        }
    }

    // ── arena management ───────────────────────────────────────────────────

    /// Allocate a fresh slot in the node arena and return its id. Reuses
    /// freed slots when available.
    pub(crate) fn alloc_node(&mut self, node: Node<'a>) -> NodeId {
        let id = self.free_head;
        if let Some(slot) = self.nodes.get_mut(id.idx())
            && let Node::Free(next) = *slot
        {
            *slot = node;
            self.free_head = next;
            return id;
        }
        let id = NodeId(self.nodes.len() as u32);
        self.nodes.push(node);
        id
    }

    /// Drop the node and recycle its slot. A `deinit` of the node's own must run first.
    pub(crate) fn free_node(&mut self, id: NodeId) {
        // Guard: callers may have stored `NodeId::NONE` in `currently_executing`
        // when `spawn_expr` failed (Subshell init error path). Nothing
        // touches `currently_executing` on that path, so the later
        // `deinit_node`/`free_node` is a no-op there too.
        if id == NodeId::NONE || id == NodeId::INTERPRETER {
            return;
        }
        debug_assert!(
            !matches!(self.node(id), Node::Free(_)),
            "double-free of {id}"
        );
        self.nodes[id.idx()] = Node::Free(self.free_head);
        self.envs.remove(id);
        self.free_head = id;
    }

    /// Gives a subshell or pipeline member its env.
    pub(crate) fn set_own_env(&mut self, id: NodeId, env: Box<ShellExecEnv<'a>>) {
        let shell = self.envs.insert(id, env);
        if let Some(base) = self.nodes[id.idx()].base_mut() {
            base.shell = shell;
        }
    }

    /// A child that a Ctrl+C we left to it killed marks its node `interrupted`
    /// (see `bun_spawn::ctrl_c`). bash runs each member of a pipeline in its own
    /// process, so inside one the interrupt only cuts that member short — the mark
    /// flows up through the sequencing states (which finish early on it, see
    /// `interrupted`) to the member, and the pipeline takes it from its rightmost
    /// member only. Anywhere else it ends us the way it ended the child, so
    /// `a; b` and `a || b` stop at `a`.
    fn propagate_interrupt(&mut self, parent: NodeId, child: NodeId) {
        if !self.node(child).base().is_some_and(|b| b.interrupted) {
            if bun_spawn::ctrl_c::Child::alive() == 0 {
                // A Ctrl+C the job handled is used up with the job (bash resets it per wait).
                bun_spawn::ctrl_c::take_received();
            }
            return;
        }
        if parent == NodeId::INTERPRETER {
            bun_spawn::ctrl_c::exit_like_child();
        }
        if let Node::Pipeline(p) = self.node(parent) {
            let rightmost = p.cmds.as_deref().is_none_or(|c| {
                c.len() < 2
                    || matches!(c.last(), Some(crate::shell::states::pipeline::CmdOrResult::Cmd(id)) if *id == child)
            });
            if rightmost {
                self.as_pipeline_mut(parent).base.interrupted = true;
            }
            return;
        }
        if !self.in_pipeline(parent) {
            bun_spawn::ctrl_c::exit_like_child();
        }
        if let Some(base) = self.nodes[parent.idx()].base_mut() {
            base.interrupted = true;
        }
    }

    /// A sequencing state stops early: Ctrl+C cut the member short, or the script is winding down.
    pub(crate) fn interrupted(&self, id: NodeId) -> bool {
        self.context_stopped()
            || self.stopping()
            || self.node(id).base().is_some_and(|b| b.interrupted)
            || self.loop_jump_pending(id)
    }

    /// A `break` or `continue` ran in `id`'s env and its loop has not seen it yet, or a
    /// [`LoopJumpKind::Stop`] ends the script of the env. The sequencing states in between stop
    /// early on it as well, which is all the unwinding there is.
    fn loop_jump_pending(&self, id: NodeId) -> bool {
        let shell = match self.node(id) {
            Node::Script(s) => s.base.shell,
            Node::Stmt(s) => s.base.shell,
            Node::Binary(s) => s.base.shell,
            Node::If(s) => s.base.shell,
            Node::For(s) => s.base.shell,
            Node::While(s) => s.base.shell,
            // These run no list of commands, so they never ask.
            Node::Free(_)
            | Node::Pipeline(_)
            | Node::Cmd(_)
            | Node::Assigns(_)
            | Node::Expansion(_)
            | Node::CondExpr(_)
            | Node::Async(_)
            | Node::Subshell(_) => return false,
        };
        self.envs[shell].loop_jump.is_some()
    }

    /// The `Bun.ModuleGraph` whose script started this was disposed (or its realm is going).
    pub(crate) fn context_stopped(&self) -> bool {
        self.context
            .is_some_and(|id| !bun_jsc::virtual_machine::VirtualMachine::get().is_context_live(id))
    }

    /// Some ancestor is a member of a multi-command pipeline.
    fn in_pipeline(&self, mut id: NodeId) -> bool {
        while id != NodeId::INTERPRETER {
            let Some(base) = self.node(id).base() else {
                return false;
            };
            if base.parent != NodeId::INTERPRETER {
                if let Node::Pipeline(p) = self.node(base.parent) {
                    if p.cmds.as_deref().is_some_and(|c| c.len() >= 2) {
                        return true;
                    }
                }
            }
            id = base.parent;
        }
        false
    }

    #[inline]
    pub(crate) fn node(&self, id: NodeId) -> &Node<'a> {
        &self.nodes[id.idx()]
    }

    // ── hoisted dispatch (PORTING.md §Dispatch hot-path) ───────────────────

    shell_state_dispatch! {
        Script,
        Stmt,
        Binary,
        Pipeline,
        Cmd,
        Assign   => Assigns,
        Expansion,
        IfClause => If,
        ForClause => For,
        WhileClause => While,
        Condexpr => CondExpr,
        Async,
        Subshell,
    }

    /// Init + start a child state node for an `ast::Expr`. For `.subshell`,
    /// dupes the parent shell env first; all other variants share `shell`.
    /// `.async` launches a job, which is no child of `parent` (`launch_job`).
    pub(crate) fn spawn_expr(
        &mut self,
        shell: EnvId,
        expr: &ast::Expr<'a>,
        parent: NodeId,
        io: IO,
    ) -> (Option<NodeId>, Yield) {
        let child = match expr {
            ast::Expr::Cmd(c) => Cmd::init(self, shell, *c, parent, io),
            ast::Expr::Binary(b) => Binary::init(self, shell, *b, parent, io),
            ast::Expr::Pipeline(p) => Pipeline::init(self, shell, *p, parent, io),
            ast::Expr::Assign(a) => Assigns::init(self, shell, *a, parent, AssignCtx::Shell, io),
            ast::Expr::If(i) => If::init(self, shell, *i, parent, io),
            ast::Expr::For(f) => For::init(self, shell, *f, parent, io),
            ast::Expr::While(w) => While::init(self, shell, *w, parent, io),
            ast::Expr::CondExpr(c) => CondExpr::init(self, shell, *c, parent, io),
            ast::Expr::Subshell(s) => {
                // Stmt/Binary callers dupe
                // the env here so `Subshell::start`/`next` can use `shell`
                // as-is. (Pipeline dupes itself and calls `Subshell::init`
                // directly, so it does NOT go through this path.)
                match Subshell::init_dupe_shell_state(self, shell, *s, parent, io) {
                    Ok(id) => id,
                    Err(e) => {
                        // No child exists, so `parent` is the node that failed.
                        // Return `None` so callers leave `currently_executing`
                        // unset (no `NodeId::NONE` sentinel needed in
                        // `deinit_node`/`free_node` for this path).
                        return (None, Yield::Throw(parent, ShellErr::new_sys(&e)));
                    }
                }
            }
            ast::Expr::Async(list) => return self.launch_job(shell, *list, parent, io),
        };
        let y = self.start_node(child);
        (Some(child), y)
    }

    /// `list &`: start `list` as a job and let `launcher` go on (`Yield::Job`).
    ///
    /// The job gets what a subshell gets, now: a copy of the env, so that the
    /// `cd`, the assignments and the loop variable of the launcher are the ones
    /// at the `&`. Its stdin is empty, as in a shell without job control.
    fn launch_job(
        &mut self,
        shell: EnvId,
        list: &'a ast::Expr<'a>,
        launcher: NodeId,
        io: IO,
    ) -> (Option<NodeId>, Yield) {
        let io = IO {
            stdin: crate::shell::io::InKind::Ignore,
            stdout: io.stdout,
            stderr: io.stderr,
        };
        let mut env = match self.envs[shell].dupe_for_subshell() {
            Ok(env) => env,
            Err(e) => return (None, Yield::Throw(launcher, ShellErr::new_sys(&e))),
        };
        env.background = true;
        // As in bash, and as for the members of a pipeline: a simple command is
        // still in the loops around it, so `break &` says nothing (and breaks
        // nothing, the loop being the launcher's). A compound job starts outside.
        if !matches!(
            list,
            ast::Expr::Cmd(_) | ast::Expr::Assign(_) | ast::Expr::Pipeline(_)
        ) {
            env.loop_depth = 0;
        }

        let capture = self.capture_owner(launcher);
        if let Some(owner) = capture {
            self.envs[owner.env].capture_holds += 1;
        }

        let scope = &mut self.envs[shell].job_scope;
        if *scope == 0 {
            self.last_job_scope += 1;
            *scope = self.last_job_scope;
        }
        let scope = *scope;
        match self.job_scopes.iter_mut().find(|s| s.id == scope) {
            Some(entry) => entry.running += 1,
            None => self.job_scopes.push(JobScope {
                id: scope,
                running: 1,
                waiter: None,
            }),
        }
        self.jobs_running += 1;

        let job = Async::init(self, env, list, io, scope, capture);
        (None, Yield::Job { job, launcher })
    }

    /// The `$( )` that `id` runs in, if any: the owner of the buffer that the
    /// captured output of a job launched by `id` goes to.
    fn capture_owner(&self, mut id: NodeId) -> Option<CaptureOwner> {
        while id != NodeId::INTERPRETER {
            let parent = match self.node(id) {
                // A job is a root, and what it launches writes where it writes.
                Node::Async(job) => return job.capture,
                Node::Script(script) => {
                    let parent = script.base.parent;
                    if parent != NodeId::INTERPRETER
                        && matches!(self.node(parent), Node::Expansion(_))
                    {
                        return Some(CaptureOwner {
                            env: script.base.shell,
                            collector: parent,
                        });
                    }
                    parent
                }
                node => node.base()?.parent,
            };
            id = parent;
        }
        None
    }

    /// `wait` in the env with this `scope` goes on when the jobs of the env
    /// have ended. False when there are none to wait for.
    pub(crate) fn park_wait(&mut self, scope: u32, cmd: NodeId) -> bool {
        match self.job_scopes.iter_mut().find(|s| s.id == scope) {
            Some(entry) => {
                entry.waiter = Some(cmd);
                true
            }
            None => false,
        }
    }

    /// A job ended. This is the only place that continues what waited for it,
    /// and at most one thing did: the `wait` of the env that launched it, the
    /// `$( )` around it, or the end of the script.
    pub(crate) fn job_done(&mut self, scope: u32, capture: Option<CaptureOwner>) -> Yield {
        self.jobs_running -= 1;

        let scopes = &mut self.job_scopes;
        let waiter = scopes.iter().position(|s| s.id == scope).and_then(|i| {
            scopes[i].running -= 1;
            if scopes[i].running > 0 {
                return None;
            }
            scopes.swap_remove(i).waiter
        });
        // The `$( )` whose last job this was, if its script is done and it waits for the jobs.
        // While a `wait` of that script is parked the script is not done, so not both are set.
        let collector = capture.filter(|owner| {
            // The `$( )` is not done before its last job is (`Expansion::child_done`),
            // so the env that it owns is there.
            let env = &mut self.envs[owner.env];
            env.capture_holds -= 1;
            env.capture_holds == 0 && Expansion::waits_for_jobs(self, owner.collector)
        });

        if let Some(cmd) = waiter
            && crate::shell::builtins::wait::is_parked(self, cmd, scope)
        {
            debug_assert!(collector.is_none());
            return crate::shell::builtin::Builtin::done(self, cmd, 0);
        }
        if let Some(owner) = collector {
            return Expansion::jobs_done(self, owner.collector);
        }
        match self.exit_code {
            Some(exit_code) if self.jobs_running == 0 => Yield::Finish(exit_code),
            _ => Yield::done(),
        }
    }

    /// Run the per-state cleanup, then recycle the slot.
    pub(crate) fn deinit_node(&mut self, id: NodeId) {
        // Guard the `NodeId::NONE` sentinel: `spawn_expr` returns it on
        // Subshell init failure, and Stmt/Binary `currently_executing` may
        // hold it. Indexing `nodes[u32::MAX-1]` would be OOB.
        if id == NodeId::NONE || id == NodeId::INTERPRETER {
            return;
        }
        // NOTE: keep in sync with shell_state_dispatch! table (the irregular Free arm keeps this hand-rolled for v1).
        match self.nodes[id.idx()].kind() {
            StateKind::Stmt => Stmt::deinit(self, id),
            StateKind::Binary => Binary::deinit(self, id),
            StateKind::Pipeline => Pipeline::deinit(self, id),
            StateKind::Expansion => Expansion::deinit(self, id),
            StateKind::Async => Async::deinit(self, id),
            // The env of a `$( )` drops after its script: not before the jobs that write into
            // its buffers are done.
            StateKind::Script => {
                debug_assert_eq!(self.envs[self.as_script(id).base.shell].capture_holds, 0)
            }
            StateKind::Cmd
            | StateKind::Assign
            | StateKind::IfClause
            | StateKind::ForClause
            | StateKind::WhileClause
            | StateKind::Condexpr
            | StateKind::Subshell => {}
            StateKind::Free => return,
        }
        self.free_node(id);
    }

    // ── root (Interpreter-as-parent) ───────────────────────────────────────

    fn on_root_child_done(&mut self, child: NodeId, exit_code: ExitCode) -> Yield {
        // A job whose list could not start (`fail`).
        if matches!(self.nodes[child.idx()], Node::Async(_)) {
            return Async::finish(self, child);
        }
        // Besides a job, only the root `Script` is a direct child of the interpreter.
        debug_assert!(matches!(self.nodes[child.idx()], Node::Script(_)));
        log!("Interpreter script finish {}", exit_code);
        self.free_node(child);
        self.exit_code = Some(exit_code);
        if self.jobs_running == 0 {
            return Yield::Finish(exit_code);
        }
        // `job_done` finishes the script after the last job.
        Yield::suspended()
    }

    #[inline]
    pub(crate) fn root_io(&self) -> &IO {
        &self.root_io
    }

    /// A node threw a JS error (`fail`): the script winds down and `finish` settles nothing.
    #[inline]
    pub(crate) fn failed(&self) -> bool {
        self.failed
    }

    /// The script is winding down (`fail` or `kill`): nothing more is expanded,
    /// spawned or sequenced, and what is in flight finishes on its own.
    #[inline]
    pub(crate) fn stopping(&self) -> bool {
        self.failed || self.killed_by.is_some()
    }

    /// The exit code of a killed script, as if the shell had died of the signal.
    pub(crate) fn killed_exit_code(&self) -> Option<ExitCode> {
        self.killed_by
            .map(|signal| ExitCode::from(signal.to_exit_code()))
    }
}

impl ShellInterpreter {
    /// Panics if already borrowed, or after `drop_interp`.
    pub(crate) fn with_mut<R>(&self, f: impl FnOnce(&mut Interpreter<'_>) -> R) -> R {
        f(self
            .interp
            .borrow_mut()
            .as_mut()
            .expect("set until drop_interp"))
    }

    pub(crate) fn resume(&self, f: impl FnOnce(&mut Interpreter<'_>) -> Yield) {
        self.with_mut(f).run(self);
    }

    /// Ends the `sleep` builtins that are due at `now`, or without a `now` all of them.
    ///
    /// The caller keeps `self` alive: a step of the script can be its last one, and on a JS
    /// thread nothing roots the wrapper once its promise is settled.
    fn wake_sleepers(&self, now: Option<&Timespec>) {
        // `finish` drops the interpreter.
        while self.exit_code.get().is_none() {
            let Some(next) = self.with_mut(|interp| sleep::wake_next(interp, now)) else {
                return self.with_mut(|interp| interp.arm_sleep_timer());
            };
            next.run(self);
        }
    }

    /// `sleep_timer` fired: ends the `sleep` that was due first, and arms the timer for the next.
    pub(crate) fn on_sleep_timer(&self, now: &Timespec) {
        if self.exit_code.get().is_some() {
            return;
        }
        // Only the event loop calls this, so nothing holds the wrapper: the step below is the
        // last use of `self`, and the timer is armed before it. Another `sleep` that is due has
        // the next turn of the event loop.
        let next = self.with_mut(|interp| {
            let next = sleep::wake_next(interp, Some(now));
            interp.arm_sleep_timer();
            next
        });
        if let Some(next) = next {
            next.run(self);
        }
    }

    /// The `Bun.ModuleGraph` of the script was disposed: every `sleep` is due at the next turn
    /// of the event loop. No step of the script runs here, under the code that disposes.
    fn expire_sleepers(&self) {
        if let Ok(mut interp) = self.interp.try_borrow_mut()
            && let Some(interp) = interp.as_mut()
        {
            interp.sleepers.expire();
            interp.arm_sleep_timer();
        }
    }

    /// The context of the `Bun.ModuleGraph` that started this script, if any.
    fn task_context(&self) -> bun_jsc::ContextId {
        match self.context.get() {
            Some(context) => context,
            None => bun_jsc::ContextId::NONE,
        }
    }

    pub(crate) fn memory_cost(&self) -> usize {
        // Heap snapshots call this on marking threads, while the JS thread is blocked in a synchronous GC.
        let interp = self.interp.try_borrow();
        let Ok(Some(interp)) = interp.as_deref() else {
            return 0;
        };
        let mut size = interp.args.memory_cost();
        size += interp.envs.root.memory_cost();
        size += interp.root_io.memory_cost();
        if let VarArgv::Vm { args_utf8 } = &interp.var_argv {
            for arg in args_utf8 {
                size += arg.slice().len();
            }
            size += args_utf8.capacity() * core::mem::size_of::<bun_core::Utf8Bytes>();
        }
        size
    }

    pub(crate) fn estimated_size(&self) -> usize {
        self.estimated_size_for_gc
    }

    #[inline]
    fn global_this_ref(&self) -> Option<&crate::jsc::JSGlobalObject> {
        self.global_this.as_deref()
    }

    /// The global, and the `idx`th JS object interpolated into the script.
    pub(crate) fn global_and_jsobj(
        &self,
        idx: u32,
    ) -> crate::jsc::JsResult<(&crate::jsc::JSGlobalObject, crate::jsc::JSValue)> {
        let Some(global) = self.global_this_ref() else {
            let message = b"Invalid JS object reference in shell";
            ShellErr::Custom(message[..].into()).throw_mini();
        };
        let jsobj = match self.this_value.try_get().and_then(js::jsobjs_get_cached) {
            Some(jsobjs) => jsobjs.get_direct_index(global, idx)?,
            None => crate::jsc::JSValue::ZERO,
        };
        if jsobj.is_empty() {
            return Err(global.throw(format_args!("Invalid JS object reference in shell")));
        }
        Ok((global, jsobj))
    }

    /// `mini` prints and exits(1); `js` raises a JS exception. Dispatch on
    /// `global_this` (set only on the JS event-loop path by
    /// `create_shell_interpreter`).
    pub(crate) fn throw(&self, err: ShellErr) {
        let Some(global) = self.global_this_ref() else {
            // Mini event loop — diverges (exit 1).
            err.throw_mini();
        };
        let _ = err.throw_js(global);
    }

    // ── run loop ───────────────────────────────────────────────────────────

    /// When `!quiet`, dup stdout/stderr (or open
    /// the null device if the process was started with that stream closed),
    /// wrap each in an `IOWriter`, and install them as `root_io.stdout/stderr`
    /// so command output reaches the terminal.
    fn setup_io_before_run(&self) -> bun_sys::Result<()> {
        if self.quiet {
            return Ok(());
        }
        let event_loop = self.event_loop;

        // ── dup stdout ─────────────────────────────────────────────────────
        log!("Duping stdout");
        let stdout = if bun_core::output::stdio::is_stdout_null() {
            open_null_device()?
        } else {
            File::from_fd(bun_sys::dup(Fd::stdout())?)
        };

        // ── dup stderr ─────────────────────────────────────────────────────
        log!("Duping stderr");
        let stderr = if bun_core::output::stdio::is_stderr_null() {
            open_null_device()?
        } else {
            File::from_fd(bun_sys::dup(Fd::stderr())?)
        };

        let [stdout_writer, stderr_writer] = [stdout, stderr].map(|file| {
            let flags = io_writer::Flags {
                polling: if is_pollable(file.fd()) {
                    io_writer::Polling::Fifo
                } else {
                    io_writer::Polling::Off
                },
                ..Default::default()
            };
            // `Bun.$` reads stdout/stderr back after completion. The mini path does not capture.
            let captured = matches!(event_loop, EventLoopHandle::Js { .. }).then(Cell::default);
            IOWriter::init(
                file,
                flags,
                event_loop,
                ShellInterpreterPtr::new(self),
                captured,
            )
        });

        self.with_mut(|interp| {
            interp.root_io.stdout = crate::shell::io::OutKind::Fd(stdout_writer);
            interp.root_io.stderr = crate::shell::io::OutKind::Fd(stderr_writer);
        });

        Ok(())
    }

    fn run(&self) -> bun_sys::Result<()> {
        log!("Interpreter(0x{:x}) run", std::ptr::from_ref(self) as usize);
        self.setup_io_before_run()?;

        self.run_script();
        Ok(())
    }

    fn run_script(&self) {
        self.resume(|interp| {
            interp.owner = Some(ShellInterpreterPtr::new(self));
            interp.context = self.context.get();
            if let crate::shell::io::InKind::Fd(stdin) = &interp.root_io.stdin {
                stdin.set_interp(interp.owner());
            }
            let (ast, io) = (interp.args.0.script_ast.get(), interp.root_io.clone());
            let root = Script::init(interp, EnvId::ROOT, ast, NodeId::INTERPRETER, io);
            Script::start(interp, root)
        });
    }

    pub(crate) fn finish(&self, exit_code: ExitCode) -> Yield {
        use crate::jsc::JSValue;

        // What ran last may have caught the signal, or have been a builtin.
        let exit_code = self
            .with_mut(|interp| interp.killed_exit_code())
            .unwrap_or(exit_code);
        log!(
            "Interpreter(0x{:x}) finish {}",
            std::ptr::from_ref(self) as usize,
            exit_code
        );

        self.exit_code.set(Some(exit_code));
        if let Some(global_this) = self.global_this_ref() {
            // Roots the wrapper until the promise is settled.
            let gc_root = self.this_value.take_root();
            if let Some(this_jsvalue) = gc_root.get() {
                let (failed, [stdout, stderr]) =
                    self.with_mut(|interp| (interp.failed, interp.take_buffered_output()));
                if failed {
                    // The trampoline that ran `fail` rejects the promise.
                    self.keep_alive.disable();
                    self.drop_interp();
                } else if let Some(resolve) = js::resolve_get_cached(this_jsvalue) {
                    let loop_ = self.event_loop;
                    let buffers = JSValue::create_buffer(global_this, stdout)
                        .and_then(|out| Ok((out, JSValue::create_buffer(global_this, stderr)?)));
                    self.keep_alive.disable();
                    self.drop_interp();
                    let _entered = loop_.entered();
                    // The shell state machine (`Yield`) has no exception channel,
                    // so the promise is settled by a top-level call of its own:
                    // what it throws is reported there, and the interpreter
                    // finishes. If the output buffers could not be built
                    // (allocation failure), the promise is rejected with that
                    // instead; a terminating VM settles nothing.
                    let event_loop = global_this.bun_vm().event_loop();
                    match buffers {
                        Ok((buffered_stdout, buffered_stderr)) => event_loop.run_callback(
                            self.task_context(),
                            resolve,
                            global_this,
                            JSValue::UNDEFINED,
                            &[
                                JSValue::js_number_from_int32(i32::from(exit_code)),
                                buffered_stdout,
                                buffered_stderr,
                            ],
                        ),
                        Err(err) if !global_this.has_pending_termination_exception() => {
                            let error = global_this.take_error(err);
                            if let Some(reject) = js::reject_get_cached(this_jsvalue) {
                                event_loop.run_callback(
                                    self.task_context(),
                                    reject,
                                    global_this,
                                    JSValue::UNDEFINED,
                                    &[error],
                                );
                            }
                        }
                        Err(_) => {}
                    }
                    js::resolve_set_cached(this_jsvalue, global_this, JSValue::UNDEFINED);
                    js::reject_set_cached(this_jsvalue, global_this, JSValue::UNDEFINED);
                }
            }
        }
        Yield::done()
    }

    /// `ShellPromise.kill()`: send `signal` to every subprocess and stop the
    /// script. Only the first call decides the exit code; a later one (say
    /// SIGKILL after a SIGTERM that was ignored) signals what is still running.
    /// Before `run()` it only marks the script, which then finishes at once.
    pub(crate) fn kill(&self, signal: bun_sys::SignalCode) {
        let running = self.this_value.is_strong();
        // The promise is already settled, by `finish` or by what `run_from_js` threw.
        if self.started.get() && !running {
            return;
        }
        let inputs = self.with_mut(|interp| {
            // The promise is already settled, by `fail`.
            if interp.failed {
                return None;
            }
            log!(
                "Interpreter(0x{:x}) kill {}",
                std::ptr::from_ref(self) as usize,
                signal.0
            );
            if interp.killed_by.is_none() {
                interp.killed_by = Some(signal);
            }
            // Not running yet: `run_from_js` sees the mark and finishes at once.
            if !running {
                return None;
            }
            // What the builtins read from: the script's own stdin (a terminal,
            // say, on which a builtin would wait forever) and the pipes between
            // pipeline members, which a descendant of a killed member can keep
            // open. Collected first, because what follows frees nodes.
            let mut inputs: Vec<Rc<IOReader>> = Vec::new();
            if let crate::shell::io::InKind::Fd(stdin) = &interp.root_io.stdin {
                inputs.push(Rc::clone(stdin));
            }
            for node in &interp.nodes {
                let Node::Cmd(cmd) = node else {
                    continue;
                };
                cmd.kill_subprocess(signal);
                if let Some(stdin) = cmd.builtin_stdin()
                    && !inputs.iter().any(|r| Rc::ptr_eq(r, stdin))
                {
                    inputs.push(Rc::clone(stdin));
                }
            }
            Some(inputs)
        });
        let Some(inputs) = inputs else {
            return;
        };
        // From here on the script can run to its end at any step (`finish`
        // settles the promise and drops the nodes), so every node is looked at
        // afresh.
        let mut next = 0;
        while self.this_value.is_strong() {
            let waiting = self.with_mut(|interp| {
                (next..interp.nodes.len()).find(|&i| {
                    matches!(&interp.nodes[i], Node::Cmd(cmd) if cmd.waits_for_pipes_after_exit())
                })
            });
            let Some(i) = waiting else {
                break;
            };
            next = i + 1;
            ShellSubprocess::close_pipes_after_kill(self, NodeId(i as u32));
        }
        // A `sleep` ends as the process of one does.
        self.wake_sleepers(None);
        // To a builtin, its input ends here.
        for input in inputs {
            input.end_for_readers(self).run(self);
        }
    }

    /// `ShellInterpreter.prototype.kill(signal?)`.
    pub(crate) fn kill_from_js(
        &self,
        cx: &mut JsScope<'_>,
        signal: JsLocal<'_>,
    ) -> crate::jsc::JsResult<()> {
        let signal = signal.to_js();
        let signal = if signal.is_undefined_or_null() {
            self.default_kill_signal
        } else {
            kill_signal_from_js(signal, cx.global())?
        };
        self.kill(signal);
        Ok(())
    }

    /// Node `id` threw and holds nothing in flight: kill the subprocesses and wind the tree down.
    /// The first failure fills `rejection`, which the trampoline passes to `reject` once it holds no node.
    pub(crate) fn fail<'a>(&'a self, id: NodeId, rejection: &mut Option<Rejection<'a>>) -> Yield {
        if let Some(first) = self.take_failure() {
            *rejection = Some(first);
        }
        let pipes: Vec<StdinPipe> = self.with_mut(|interp| {
            if !interp.failed() {
                return Vec::new();
            }
            // A `sleep` is due at the next turn of the event loop: this runs inside a step of the script.
            interp.sleepers.expire();
            interp.arm_sleep_timer();
            let cmds = interp.nodes.iter_mut().filter_map(|node| match node {
                Node::Cmd(cmd) => Some(cmd),
                _ => None,
            });
            cmds.filter_map(|cmd| {
                cmd.kill_subprocess(bun_sys::SignalCode::SIGKILL);
                cmd.stdin_pipe.take()
            })
            .collect()
        });
        // Runs script, so outside the borrow.
        pipes.iter().for_each(StdinPipe::cancel);
        self.with_mut(|interp| {
            let parent = interp
                .node(id)
                .base()
                .map_or(NodeId::INTERPRETER, |b| b.parent);
            interp.child_done(parent, id, 1)
        })
    }

    /// Throws if the piped body failed.
    pub(crate) fn finish_stdin_pipe(&self, pipe: StdinPipe) -> crate::jsc::JsResult<()> {
        match self.global_this_ref() {
            Some(global) => pipe.finish(global),
            None => Ok(()),
        }
    }

    pub(crate) fn reject(&self, (global_this, reject, error): Rejection<'_>) {
        let _entered = self.event_loop.entered();
        global_this.bun_vm().event_loop().run_callback(
            self.task_context(),
            reject,
            global_this,
            crate::jsc::JSValue::UNDEFINED,
            &[error],
        );
    }

    /// Take the pending exception and set `failed`; `Some` when the promise still has to be rejected.
    fn take_failure(&self) -> Option<Rejection<'_>> {
        use crate::jsc::JSValue;

        // Mini event loop: `throw` prints and exits instead.
        let global_this = self.global_this_ref()?;
        log!(
            "Interpreter(0x{:x}) take failure",
            std::ptr::from_ref(self) as usize
        );

        // A pending termination (`worker.terminate()`) keeps unwinding and settles nothing.
        let error = if global_this.has_pending_termination_exception() {
            None
        } else {
            let error = global_this.try_take_exception().and_then(JSValue::to_error);
            debug_assert!(
                error.is_some(),
                "Yield::Failed without a pending JS exception"
            );
            // Nothing was thrown: the node finishes with exit code 1 and the script goes on.
            Some(error?)
        };

        // A second pipeline member failed: the promise is already rejected.
        if self.with_mut(|interp| core::mem::replace(&mut interp.failed, true)) {
            return None;
        }

        let error = error?;
        let this_jsvalue = self.this_value.try_get()?;
        let reject = js::reject_get_cached(this_jsvalue);
        js::resolve_set_cached(this_jsvalue, global_this, JSValue::UNDEFINED);
        js::reject_set_cached(this_jsvalue, global_this, JSValue::UNDEFINED);
        Some((global_this, reject?, error))
    }

    /// JS-host entrypoint — sets up root IO
    /// (unless quiet), spawns the root `Script` node, and starts ticking.
    pub(crate) fn run_from_js(&self, cx: &mut JsScope<'_>) -> crate::jsc::JsResult<()> {
        let global_this = cx.global();
        log!(
            "Interpreter(0x{:x}) runFromJS",
            std::ptr::from_ref(self) as usize
        );

        // `finish` drops all nodes, so only one root `Script` may run.
        if self.started.replace(true) {
            return Ok(());
        }
        // `kill()` came first: nothing runs, and `finish` reports the signal.
        if self.with_mut(|interp| interp.killed_by.is_some()) {
            self.this_value.upgrade(global_this);
            self.finish(0).run(self);
            return Ok(());
        }
        if let Err(e) = self.setup_io_before_run() {
            self.drop_interp();
            let shellerr = ShellErr::new_sys(&e);
            return Err(throw_shell_err(shellerr, self.event_loop, global_this));
        }
        self.this_value.upgrade(global_this);
        let vm = global_this.bun_vm();
        self.context.set(
            vm.as_graph_context(vm.context_of_caller())
                .map(bun_jsc::ScriptExecutionContext::id),
        );

        self.run_script();
        if global_this.has_exception() {
            return Err(crate::jsc::JsError::Thrown);
        }

        Ok(())
    }

    /// Drops the `Interpreter` without waiting for the wrapper to be collected.
    fn drop_interp(&self) {
        debug_assert!(self.with_mut(|it| it.nodes.iter().all(|n| matches!(n, Node::Free(_)))));
        // Note: free the parse arena eagerly. `bun_alloc::Arena` is
        // a `MimallocArena` (a full `mi_heap_t`): every shell parse pulls
        // several fresh 64 KiB pages, and with `MI_DEBUG=3` each page-init
        // runs `mi_assert_expensive(mi_mem_is_zero(page, 64 KiB))`. Under the
        // shell-load.test.ts fixture (30 000 back-to-back `$\`...\`` calls)
        // those pages are held until JSC finalizes the wrapper, so RSS grows
        // ~220 KiB per pending interpreter and >50 % of CPU is spent
        // re-scanning freshly-mmap'd zero pages. Dropping it here returns the
        // pages to mimalloc's pool immediately so subsequent parses reuse them
        // (`memid.initially_zero == false` → the expensive scan is skipped)
        // and memory stays flat.
        *self.interp.borrow_mut() = None;
    }
}

impl Interpreter<'_> {
    fn take_buffered_output(&mut self) -> [Vec<u8>; 2] {
        let (io, env) = (&self.root_io, &mut self.envs.root);
        [
            (&io.stdout, &mut env.buffered_stdout),
            (&io.stderr, &mut env.buffered_stderr),
        ]
        .map(|(out, buffered)| match out {
            crate::shell::io::OutKind::Fd(writer) => {
                writer.captured.as_ref().map(Cell::take).unwrap_or_default()
            }
            _ => core::mem::take(buffered),
        })
    }
}

impl VarArgv {
    /// Appends the value of `$N` to `out`. Returns whether `$N` is set.
    ///
    /// `IN_FORM` makes what a `${N<op>word}` calls another function than the one that `$N` calls, which has no
    /// other caller and stays inline there.
    pub(crate) fn append<const IN_FORM: bool>(
        &mut self,
        out: &mut Vec<u8>,
        original_int: u32,
    ) -> bool {
        let mut int = original_int;
        match self {
            VarArgv::Vm { args_utf8 } => {
                if int == 0 {
                    if let Ok(p) = bun_core::self_exe_path() {
                        out.extend_from_slice(p.as_bytes());
                    }
                    return true;
                }
                int -= 1;

                let vm = bun_jsc::virtual_machine::VirtualMachine::get();
                if let Some(main) = vm.main() {
                    if int == 0 {
                        out.extend_from_slice(main);
                        return true;
                    }
                    int -= 1;
                }

                if let Some(worker) = vm.worker_ref() {
                    let argv = worker.argv();
                    if int as usize >= argv.len() {
                        return false;
                    }
                    if args_utf8.len() != argv.len() {
                        args_utf8.reserve(argv.len());
                        for arg in argv {
                            args_utf8
                                .push(crate::node::process::worker_option_string(arg).into_utf8());
                        }
                    }
                    out.extend_from_slice(args_utf8[int as usize].slice());
                    return true;
                }

                if (int as usize) < vm.argv.len() {
                    out.extend_from_slice(&vm.argv[int as usize]);
                    return true;
                }
                false
            }
            VarArgv::Command(ctx) => {
                // SAFETY: derived from the `ctx` argument of `init_and_run_impl`, which outlives the interpreter.
                let ctx = unsafe { ctx.as_ref() };
                if int as usize > ctx.passthrough.len() {
                    return false;
                }
                if int == 0 {
                    if let Some(last) = ctx.positionals.last() {
                        out.extend_from_slice(last);
                    }
                    return true;
                }
                out.extend_from_slice(&ctx.passthrough[int as usize - 1]);
                true
            }
        }
    }
}

impl Drop for ShellInterpreter {
    fn drop(&mut self) {
        log!(
            "Interpreter(0x{:x}) drop",
            std::ptr::from_ref(self) as usize
        );
        if let Some(interp) = self.interp.get_mut() {
            for node in &mut interp.nodes {
                if let Node::Cmd(cmd) = node {
                    cmd.deinit_from_finalizer();
                }
            }
        }
    }
}

/// On the mini event
/// loop this prints to stderr and `exit(1)`s (diverges); on the JS event loop
/// it raises a JS exception via [`ShellErr::throw_js`] and returns
/// `JsError::Thrown`.
pub(crate) fn throw_shell_err(
    e: ShellErr,
    event_loop: EventLoopHandle,
    global: &crate::jsc::JSGlobalObject,
) -> crate::jsc::JsError {
    match event_loop {
        EventLoopHandle::Mini(_) => e.throw_mini(),
        EventLoopHandle::Js { .. } => e.throw_js(global),
    }
}

/// The signal argument of `.kill()` / `.killSignal()`: a name or a number, as
/// for `Subprocess.kill()`, except that 0 (which only probes) is refused.
pub(crate) fn kill_signal_from_js(
    value: crate::jsc::JSValue,
    global: &crate::jsc::JSGlobalObject,
) -> crate::jsc::JsResult<bun_sys::SignalCode> {
    let signal = bun_sys_jsc::signal_code_jsc::from_js(value, global)?;
    if signal.0 == 0 {
        return Err(global.throw_invalid_arguments(format_args!(
            "Invalid signal: must be a signal name or a number from 1 to 31"
        )));
    }
    Ok(signal)
}

// ────────────────────────────────────────────────────────────────────────────
// ShellExecEnv
// ────────────────────────────────────────────────────────────────────────────

/// Shell execution environment (env vars, cwd, captured stdout/stderr).
pub(crate) struct ShellExecEnv<'a> {
    pub(crate) buffered_stdout: Vec<u8>,
    pub(crate) buffered_stderr: Vec<u8>,
    pub(crate) shell_env: EnvMap<'a>,
    pub(crate) cmd_local_env: EnvMap<'a>,
    pub(crate) export_env: EnvMap<'a>,
    __prev_cwd: RefPtr<RefCountedStr>,
    __cwd: RefPtr<RefCountedStr>,
    pub(crate) cwd_fd: OwnedFd,
    /// Loops that are running in this env: a `for` from its body on, a `while` or
    /// `until` from its condition on. `break` and `continue` mean something only
    /// when it is not zero.
    pub(crate) loop_depth: u32,
    /// A `break` or `continue` ran and the loop it names has not seen it yet,
    /// or a [`LoopJumpKind::Stop`] ends the script of this env. The sequencing
    /// states in between finish early on it (see `Interpreter::interrupted`).
    pub(crate) loop_jump: Option<LoopJump>,
    /// The env of a job (`list &`), or a copy made inside one. What runs in it is
    /// not a foreground child, and a `$( )` in it does not read the script's stdin.
    pub(crate) background: bool,
    /// Names the jobs this env launched, for `wait`. 0 until it launches one.
    pub(crate) job_scope: u32,
    /// Jobs launched inside the `$( )` that owns this env and still running. They
    /// write into its buffers, so the `$( )` is not done before they are
    /// (`Expansion::child_done`).
    pub(crate) capture_holds: u32,
}

/// The running jobs of one env. See `ShellExecEnv::job_scope`.
struct JobScope {
    id: u32,
    running: u32,
    /// The `Cmd` of a `wait` that is waiting for them.
    waiter: Option<NodeId>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum LoopJumpKind {
    Break,
    Continue,
    /// Not for a loop: a `${NAME:?word}` failed or a `${...}` is no form that Bun Shell has. Every
    /// list of commands of the env ends, and no loop takes the jump, so the script of the env ends
    /// too, with this status. `levels` is not read.
    Stop(ExitCode),
}

#[derive(Clone, Copy)]
pub(crate) struct LoopJump {
    pub(crate) kind: LoopJumpKind,
    /// Loops left to go, counting the one the jump is meant for.
    pub(crate) levels: u32,
}

/// Index into [`ShellExecEnvs`]: the id of the node that owns the env.
#[derive(Clone, Copy)]
pub(crate) struct EnvId(NodeId);

impl EnvId {
    pub(crate) const ROOT: EnvId = EnvId(NodeId::INTERPRETER);
}

pub(crate) struct ShellExecEnvs<'a> {
    owned: Vec<Option<Box<ShellExecEnv<'a>>>>,
    root: ShellExecEnv<'a>,
}

impl<'a> ShellExecEnvs<'a> {
    /// `free_node(owner)` drops the env.
    pub(crate) fn insert(&mut self, owner: NodeId, env: Box<ShellExecEnv<'a>>) -> EnvId {
        if self.owned.len() <= owner.idx() {
            self.owned.resize_with(owner.idx() + 1, || None);
        }
        self.owned[owner.idx()] = Some(env);
        EnvId(owner)
    }

    pub(crate) fn remove(&mut self, owner: NodeId) {
        if let Some(env) = self.owned.get_mut(owner.idx()) {
            *env = None;
        }
    }
}

impl<'a> core::ops::Index<EnvId> for ShellExecEnvs<'a> {
    type Output = ShellExecEnv<'a>;

    fn index(&self, EnvId(owner): EnvId) -> &Self::Output {
        if owner == NodeId::INTERPRETER {
            return &self.root;
        }
        self.owned[owner.idx()]
            .as_ref()
            .expect("env outlives its nodes")
    }
}

impl core::ops::IndexMut<EnvId> for ShellExecEnvs<'_> {
    fn index_mut(&mut self, EnvId(owner): EnvId) -> &mut Self::Output {
        if owner == NodeId::INTERPRETER {
            return &mut self.root;
        }
        self.owned[owner.idx()]
            .as_mut()
            .expect("env outlives its nodes")
    }
}

impl<'a> ShellExecEnv<'a> {
    pub(crate) fn memory_cost(&self) -> usize {
        let mut size = core::mem::size_of::<ShellExecEnv>();
        size += self.shell_env.memory_cost();
        size += self.cmd_local_env.memory_cost();
        size += self.export_env.memory_cost();
        size += self.cwd().len();
        size += self.prev_cwd().len();
        size += self.buffered_stderr.memory_cost();
        size += self.buffered_stdout.memory_cost();
        size
    }

    #[inline]
    pub(crate) fn cwd(&self) -> &[u8] {
        self.__cwd.byte_slice()
    }

    #[inline]
    pub(crate) fn prev_cwd(&self) -> &[u8] {
        self.__prev_cwd.byte_slice()
    }

    /// Heap-allocates a
    /// fresh env for a subshell/pipeline child: dups `cwd_fd`, clones
    /// `shell_env`/`export_env`, and gives it a fresh empty `cmd_local_env`.
    pub(crate) fn dupe_for_subshell(&self) -> bun_sys::Result<Box<Self>> {
        let cwd_fd = OwnedFd(bun_sys::dup(self.cwd_fd.fd())?);
        Ok(Box::new(ShellExecEnv {
            buffered_stdout: Vec::new(),
            buffered_stderr: Vec::new(),
            shell_env: self.shell_env.clone(),
            cmd_local_env: EnvMap::init(),
            export_env: self.export_env.clone(),
            __prev_cwd: self.__prev_cwd.clone(),
            __cwd: self.__cwd.clone(),
            cwd_fd,
            // The loop around a subshell runs in the parent env and never sees
            // a `break` from in here. `$( )` and a pipeline member are still in
            // their loops and `break` ends what is left of them. As in bash,
            // `( )` starts out of any loop, so `break` there only warns:
            // `Subshell` takes it out again, and so do `Pipeline` with a
            // member and `launch_job` with a job that is a compound command.
            loop_depth: self.loop_depth,
            loop_jump: None,
            background: self.background,
            job_scope: 0,
            capture_holds: 0,
        }))
    }

    /// `cd -`.
    #[inline]
    pub(crate) fn change_prev_cwd(&mut self) -> bun_sys::Result<()> {
        self.change_cwd_impl(self.__prev_cwd.clone().byte_slice(), false)
    }

    /// Thin `in_init = false` wrapper. Accepts the un-terminated slice and
    /// lets `change_cwd_impl` re-NUL into its join buffer.
    #[inline]
    pub(crate) fn change_cwd(&mut self, new_cwd: &[u8]) -> bun_sys::Result<()> {
        self.change_cwd_impl(new_cwd, false)
    }

    /// Resolves `new_cwd_` (absolute, or relative to current `cwd()`), opens it
    /// with `O_DIRECTORY`, and on success rotates `__cwd`/`__prev_cwd`/`cwd_fd`.
    /// Always writes `PWD` into `export_env`; `OLDPWD` is written only when
    /// `!in_init` (the very first cwd has no meaningful "previous").
    pub(crate) fn change_cwd_impl(
        &mut self,
        new_cwd_: &[u8],
        in_init: bool,
    ) -> bun_sys::Result<()> {
        let new_cwd = match bun_paths::is_absolute(new_cwd_) {
            true => bun_paths::Path::from(new_cwd_),
            false => {
                let mut resolved = bun_paths::Path::join(&[self.cwd(), new_cwd_]);
                resolved.truncate(bun_paths::without_trailing_sep(&resolved).len());
                // `shell_get_path` can put `/a` and `\a` on different drives.
                match bun_paths::root(self.cwd()) {
                    b"/" => resolved.into_portable(),
                    _ => resolved,
                }
            }
        };
        // The same limit on every platform.
        const MAX_CWD_BYTES: usize = 4096;
        if new_cwd.len() >= MAX_CWD_BYTES {
            return Err(bun_sys::Error::from_code(
                bun_sys::E::ENAMETOOLONG,
                bun_sys::Tag::chdir,
            ));
        }
        let new_cwd_z: &bun_core::ZStr = &new_cwd;

        self.cwd_fd = OwnedFd(shell_openat(
            self.cwd_fd.fd(),
            new_cwd_z,
            bun_sys::O::DIRECTORY | bun_sys::O::RDONLY,
            0,
        )?);

        let cwd = RefCountedStr::init(new_cwd_z.as_bytes().into());
        self.__prev_cwd = core::mem::replace(&mut self.__cwd, cwd);

        // Only `OLDPWD` is gated on `!in_init`;
        // `PWD` is written unconditionally so the very first env (built during
        // `init()` with `in_init = true`) still exports the resolved cwd.
        if !in_init {
            let oldpwd = EnvStr::Refcounted(self.__prev_cwd.clone());
            self.export_var(EnvStr::Slice(b"OLDPWD"), Some(oldpwd));
        }
        let pwd = EnvStr::Refcounted(self.__cwd.clone());
        self.export_var(EnvStr::Slice(b"PWD"), Some(pwd));

        Ok(())
    }

    /// Routes `label = value` into an env map depending on where the
    /// assignment appeared (`FOO=1 cmd` → cmd-local, bare `FOO=1` → shell, or
    /// export if `FOO` is exported).
    pub(crate) fn assign_var(
        &mut self,
        label: EnvStr<'a>,
        value: EnvStr<'a>,
        assign_ctx: AssignCtx,
    ) {
        match assign_ctx {
            AssignCtx::Cmd => self.cmd_local_env.insert(label, value),
            AssignCtx::Shell if self.export_env.is_assigned_by(&label) => {
                self.export_env.insert(label, value)
            }
            AssignCtx::Shell => self.shell_env.insert(label, value),
        }
    }

    /// `export label=value`, or `export label` without a value. `shell_env` is read before `export_env`, so a name is
    /// only in one of them.
    pub(crate) fn export_var(&mut self, label: EnvStr<'a>, value: Option<EnvStr<'a>>) {
        let unexported = self.shell_env.take_for_export(&label);
        match value.or(unexported) {
            Some(value) => self.export_env.insert(label, value),
            None if self.export_env.contains(&label) => {}
            None => self.export_env.insert(label, EnvStr::Slice(b"")),
        }
    }

    /// Looks up `$HOME` (`$USERPROFILE` on Windows) in `shell_env` first, then
    /// `export_env`. Falls back to `""` (or `/data/local/tmp` on Android) so
    /// `cd` with no args / `~` expansion never sees a null.
    pub(crate) fn get_homedir(&self) -> &[u8] {
        let key: &[u8] = if cfg!(windows) {
            b"USERPROFILE"
        } else {
            b"HOME"
        };
        self.shell_env
            .get(key)
            .or_else(|| self.export_env.get(key))
            .unwrap_or(if bun_core::env::IS_ANDROID {
                b"/data/local/tmp"
            } else {
                b""
            })
    }
}

// ────────────────────────────────────────────────────────────────────────────
// ShellArgs (AST + arena)
// ────────────────────────────────────────────────────────────────────────────

/// Self-referential: boxed for a stable address.
pub(crate) struct ShellArgs<'a>(AliasableBox<ShellArgsInner<'a>>);

struct ShellArgsInner<'a> {
    /// Root AST node. Borrows from `__arena`, so it is set after boxing.
    script_ast: Cell<ast::Script<'a>>,
    /// Arena owning the parsed AST nodes, tokens, and string pool.
    __arena: bun_alloc::Arena,
}

// ────────────────────────────────────────────────────────────────────────────
// EventLoopHandle
// ────────────────────────────────────────────────────────────────────────────

/// `bun.jsc.EventLoopHandle` — tagged union over `{ js: *JSEventLoop, mini:
/// *MiniEventLoop }`. The real type lives in
/// `bun_event_loop` and re-exported through `bun_jsc`; shell re-exports it
/// here so `IOReader`/`IOWriter`/builtin tasks keep their existing import path.
pub(crate) use bun_event_loop::EventLoopHandle;

// ────────────────────────────────────────────────────────────────────────────
// Convenience re-exports for state modules
// ────────────────────────────────────────────────────────────────────────────

pub(crate) use crate::shell::io_reader::IOReader;
pub(crate) use crate::shell::io_writer::IOWriter;
pub(crate) use crate::shell::states::assigns::AssignCtx;

const NULL_DEVICE: &bun_core::ZStr =
    bun_core::ZStr::from_slice_with_nul(concat!(bun_core::null_device!(), "\0").as_bytes());

/// Open `/dev/null` `O_RDWR`
/// on POSIX, `nul` on Windows. Used when a stdio stream was closed at process
/// start so we have *something* to dup into the shell's root IO. Must be
/// writable: `setup_io_before_run` installs the result as the stdout/stderr
/// `IOWriter` target (and `init` uses it for stdin), so `RDWR` covers both.
fn open_null_device() -> bun_sys::Result<File> {
    File::open(NULL_DEVICE, bun_sys::O::RDWR, 0)
}

/// `false` (synchronous writes) if `fstat` fails.
pub(crate) fn is_pollable(fd: Fd) -> bool {
    #[cfg(windows)]
    {
        !bun_sys::windows::is_disk_file(fd)
    }
    #[cfg(unix)]
    {
        let mode = match bun_sys::fstat(fd) {
            Ok(st) => st.st_mode,
            Err(_) => return false,
        };
        let fmt = mode & libc::S_IFMT;
        #[cfg(target_os = "macos")]
        {
            // macOS allows polling regular files, but our IOWriter has a
            // better dedicated path for them — exclude S_ISREG explicitly.
            if fmt == libc::S_IFREG {
                return false;
            }
        }
        fmt == libc::S_IFIFO || fmt == libc::S_IFSOCK || bun_sys::isatty(fd)
    }
}

/// Same test as [`is_pollable`] minus the `isatty()` check — used when the
/// caller already has a cached `st_mode` (e.g. from `Builtin` stdio setup) and
/// no fd is at hand.
pub(crate) fn is_pollable_from_mode(mode: bun_sys::Mode) -> bool {
    #[cfg(windows)]
    {
        let _ = mode;
        false
    }
    #[cfg(unix)]
    {
        // `libc::S_IFMT` etc. are mode_t (u16 on Darwin/FreeBSD, u32 on Linux);
        // widen so the `mode: u32` arg compares uniformly.
        let fmt = mode & libc::S_IFMT as u32;
        #[cfg(target_os = "macos")]
        {
            // macOS allows polling regular files, but our IOWriter has a
            // better dedicated path for them — exclude S_ISREG explicitly.
            if fmt == libc::S_IFREG as u32 {
                return false;
            }
        }
        fmt == libc::S_IFIFO as u32 || fmt == libc::S_IFSOCK as u32
    }
}

/// Unlike `Dir`, leaves a descriptor that landed on 0-2 open. Unlike `File`, tolerates EBADF.
pub(crate) struct OwnedFd(pub(crate) Fd);

impl OwnedFd {
    pub(crate) fn fd(&self) -> Fd {
        self.0
    }
}

impl Drop for OwnedFd {
    fn drop(&mut self) {
        use bun_sys::FdExt;
        let _ = self.0.close_allowing_bad_file_descriptor(None);
    }
}

/// Joins `parts` into an owned, normalized path. Fails with `ENAMETOOLONG` if the result is
/// too long for the `MAX_PATH_BYTES` buffers that the fs layers copy paths into.
pub(crate) fn shell_join_path(
    syscall: bun_sys::Tag,
    parts: &[&[u8]],
) -> bun_sys::Result<bun_core::ZBox> {
    let joined = bun_paths::Path::join(parts);
    if joined.len() >= bun_paths::MAX_PATH_BYTES {
        return Err(bun_sys::Error::from_code(bun_sys::E::ENAMETOOLONG, syscall).with_path(&joined));
    }
    Ok(joined.to_zbox())
}

/// Resolves a builtin's path `operand` against the shell's `cwd`.
pub(crate) fn shell_resolve_operand(
    syscall: bun_sys::Tag,
    cwd: &[u8],
    operand: &[u8],
) -> bun_sys::Result<bun_core::ZBox> {
    if operand.is_empty() {
        Err(bun_sys::Error::from_code(bun_sys::E::ENOENT, syscall))
    } else if bun_paths::is_absolute(operand) {
        shell_join_path(syscall, &[operand])
    } else {
        shell_join_path(syscall, &[cwd, operand])
    }
}

/// Windows-only: rewrite shell paths so POSIX-absolute `/foo` resolves onto
/// `dirfd`'s drive root, `/dev/null` maps to `NUL`, and relative paths are
/// joined against `dirfd`'s real path. An empty path stays empty. Returns a
/// NUL-terminated slice that either borrows `buf` or is `to` itself. Fails with
/// `ENAMETOOLONG` (tagged with `syscall` and `to`) if the rewritten path is too long.
#[cfg(windows)]
fn shell_get_path<'a>(
    dirfd: Fd,
    to: &'a bun_core::ZStr,
    buf: &'a mut bun_paths::Path,
    syscall: bun_sys::Tag,
) -> bun_sys::Result<&'a bun_core::ZStr> {
    if to.as_bytes() == b"/dev/null" {
        return Ok(NULL_DEVICE);
    }
    if to.is_empty() || (bun_paths::is_fully_qualified(to) && !to.starts_with(b"/")) {
        return Ok(to);
    }
    let mut dir_buf = bun_paths::path_buffer_pool::get();
    let dirpath = |buf| bun_sys::get_fd_path(dirfd, buf).map_err(|e| e.with_fd(dirfd));
    let base: &[u8] = match to.first() {
        // On the current drive, as for `cp`, `mkdir` and `touch`.
        Some(b'\\') => b"",
        Some(b'/') => bun_paths::volume(dirpath(&mut dir_buf)?),
        _ => dirpath(&mut dir_buf)?,
    };
    let mut path = bun_paths::Path::join(&[base, to.as_bytes()]);
    path.add_current_drive();
    *buf = path.check_len().map_err(|_| {
        bun_sys::Error::from_code(bun_sys::E::ENAMETOOLONG, syscall).with_path(to.as_bytes())
    })?;
    Ok(buf)
}

/// On Windows `//a/b` is below the root of the drive for `shell_get_path`, and a share for the system.
pub(crate) fn names_two_files(path: &[u8]) -> bool {
    cfg!(windows) && path.starts_with(b"/") && bun_paths::is_fully_qualified(path)
}

/// Resolved by the shell (cwd join, or the Windows `*at()` emulation), `""` would name the cwd.
pub(crate) fn reject_empty_path(path: &[u8], syscall: bun_sys::Tag) -> bun_sys::Result<()> {
    if path.is_empty() {
        return Err(bun_sys::Error::from_code(bun_sys::E::ENOENT, syscall));
    }
    Ok(())
}

/// Windows: rewrite the path via `shell_get_path` then `bun_sys::stat`, tagging
/// the error with the *original* `path_` (not the rewritten one). POSIX: plain
/// `bun_sys::fstatat(dir, path_)`.
// consumed by states/CondExpr (`[[ -e/-f/-d ... ]]`) and the `ls` builtin
pub(crate) fn shell_statat(dir: Fd, path_: &bun_core::ZStr) -> bun_sys::Result<bun_sys::Stat> {
    reject_empty_path(path_.as_bytes(), bun_sys::Tag::fstatat)?;
    #[cfg(windows)]
    {
        let mut buf = bun_paths::Path::new();
        let p = shell_get_path(dir, path_, &mut buf, bun_sys::Tag::fstatat)?;
        return bun_sys::stat(p).map_err(|e| e.with_path(path_.as_bytes()));
    }
    #[cfg(not(windows))]
    {
        bun_sys::fstatat(dir, path_)
    }
}

/// `shell_statat` without following a final symlink.
pub(crate) fn shell_lstatat(dir: Fd, path_: &bun_core::ZStr) -> bun_sys::Result<bun_sys::Stat> {
    reject_empty_path(path_.as_bytes(), bun_sys::Tag::fstatat)?;
    #[cfg(windows)]
    {
        let mut buf = bun_paths::Path::new();
        let p = shell_get_path(dir, path_, &mut buf, bun_sys::Tag::fstatat)?;
        return bun_sys::lstat(p).map_err(|e| e.with_path(path_.as_bytes()));
    }
    #[cfg(not(windows))]
    {
        bun_sys::lstatat(dir, path_)
    }
}

/// Whether `mode` (`R_OK`, `W_OK` or `X_OK`) is granted at `path_`, as access(2) has it: to the
/// real user and group IDs.
///
/// Windows: a file can be read if it is there, written if it is not read-only, and executed if
/// the system takes its name for a program. A directory can be searched.
pub(crate) fn shell_access(dir: Fd, path_: &bun_core::ZStr, mode: i32) -> bool {
    if path_.is_empty() {
        return false;
    }
    #[cfg(windows)]
    {
        let mut buf = bun_paths::Path::new();
        let Ok(p) = shell_get_path(dir, path_, &mut buf, bun_sys::Tag::access) else {
            return false;
        };
        if mode != bun_sys::posix::X_OK {
            return bun_sys::access(p, mode).is_ok();
        }
        bun_sys::stat(p).is_ok_and(|st| {
            bun_sys::S::ISDIR(st.st_mode as _) || bun_sys::is_executable_file_path(p)
        })
    }
    #[cfg(not(windows))]
    {
        bun_sys::access_at(dir, path_, mode)
    }
}

/// POSIX: `bun_sys::openat` with the error tagged `.with_path(path)`.
/// Windows: for `O_DIRECTORY` opens, rewrite POSIX-absolute paths via
/// `shell_get_path` and use `openDirAtWindowsA(.iterable=true)`; for file
/// opens, resolve via `shell_get_path` then `bun_sys::open`.
pub(crate) fn shell_openat(
    dir: Fd,
    path: &bun_core::ZStr,
    flags: i32,
    perm: bun_sys::Mode,
) -> bun_sys::Result<Fd> {
    reject_empty_path(path.as_bytes(), bun_sys::Tag::open)?;
    #[cfg(windows)]
    {
        if flags & bun_sys::O::DIRECTORY != 0 {
            if bun_paths::has_leading_sep(path.as_bytes()) {
                let mut buf = bun_paths::Path::new();
                let p = shell_get_path(dir, path, &mut buf, bun_sys::Tag::open)?;
                return bun_sys::open_dir_at_windows_a(
                    dir,
                    p.as_bytes(),
                    bun_sys::WindowsOpenDirOptions {
                        iterable: true,
                        no_follow: flags & bun_sys::O::NOFOLLOW != 0,
                        ..Default::default()
                    },
                )
                .map_err(|e| e.with_path(path.as_bytes()));
            }
            return bun_sys::open_dir_at_windows_a(
                dir,
                path.as_bytes(),
                bun_sys::WindowsOpenDirOptions {
                    iterable: true,
                    no_follow: flags & bun_sys::O::NOFOLLOW != 0,
                    ..Default::default()
                },
            )
            .map_err(|e| e.with_path(path.as_bytes()));
        }
        let mut buf = bun_paths::Path::new();
        let p = shell_get_path(dir, path, &mut buf, bun_sys::Tag::open)?;
        return bun_sys::open(p, flags, perm);
    }
    #[cfg(not(windows))]
    {
        bun_sys::openat(dir, path, flags, perm).map_err(|e| e.with_path(path.as_bytes()))
    }
}

// ────────────────────────────────────────────────────────────────────────────
// ShellTask
// ────────────────────────────────────────────────────────────────────────────

pub(crate) type WorkPoolTask = bun_threading::work_pool::Task;

/// How [`PoolTask`] and the rm/cp builtins get back from the thread pool.
///
/// Their context is `ContextId::NONE`: a step is what its interpreter is waiting for, and the
/// interpreter checks its own context before anything reaches script (`Interpreter::interrupted`,
/// `finish`, `fail`).
pub(crate) struct ShellTask {
    event_loop: bun_io::EventLoopCtx,
    /// How the pool thread bounces the task back to its owning loop; held only
    /// while the task is out on the pool. For a JS
    /// loop this is the ticket its VM waits for: the context lives in
    /// interpreter state a JS wrapper may own.
    pub(super) poster: Option<bun_jsc::ConcurrentPoster>,
    keep_alive: bun_io::KeepAlive,
    /// Live when the task runs: the interpreter does not finish before its tasks have reported.
    pub(super) interp: ShellInterpreterPtr,
    /// Intrusive queue node for posting the task from the worker to the main thread.
    pub(crate) concurrent_task: bun_event_loop::EventLoopTask,
}

// SAFETY: pool threads write the node, copy `event_loop` and `interp`, and post through `poster`. The task
// is run and dropped on its loop's thread.
unsafe impl Send for ShellTask {}

impl Drop for ShellTask {
    fn drop(&mut self) {
        self.keep_alive.unref(self.event_loop);
    }
}

impl ShellTask {
    /// A subtask created on a pool thread (`ls -R` discovering a directory):
    /// it reports to the same loop as `parent`, whose poster was captured on
    /// the JS thread — nothing here derives one from the VM.
    #[track_caller]
    fn new_child(parent: &ShellTask) -> Self {
        ShellTask {
            // Spelled out so `#[track_caller]` names this site, not `Option::clone`.
            #[allow(clippy::manual_map)]
            poster: match &parent.poster {
                Some(p) => Some(p.clone()),
                None => None,
            },
            event_loop: parent.event_loop,
            keep_alive: Default::default(),
            interp: parent.interp,
            concurrent_task: Default::default(),
        }
    }

    #[track_caller]
    fn new_no_ref(interp: &Interpreter) -> Self {
        ShellTask {
            poster: Some(bun_jsc::ConcurrentPoster::from_event_loop_handle(
                &interp.event_loop,
            )),
            event_loop: interp.event_loop.as_event_loop_ctx(),
            keep_alive: Default::default(),
            interp: interp.owner(),
            concurrent_task: Default::default(),
        }
    }

    /// For a task that is about to leave its loop's thread: takes the ticket and the keep-alive.
    #[track_caller]
    pub(super) fn new(interp: &Interpreter) -> Self {
        let task = Self::new_no_ref(interp);
        task.keep_alive.ref_(task.event_loop);
        task
    }

    /// Moved out: the owning thread may free the task once it is queued.
    pub(super) fn take_poster(&mut self) -> bun_jsc::ConcurrentPoster {
        self.poster.take().expect("held on the pool")
    }
}

/// What a [`PoolTask`] takes to the pool and back.
pub(crate) trait ShellWork: Send + 'static {
    const TAG: bun_event_loop::TaskTag;
    fn run_from_thread_pool(&mut self, task: &ShellTask);
    fn run_from_main_thread(&mut self, interp: &mut Interpreter) -> Yield;
}

/// Owned by the pool, then by the queue of the interpreter's loop.
pub(crate) struct PoolTask<W> {
    work_task: WorkPoolTask,
    task: ShellTask,
    work: W,
}

bun_threading::intrusive_work_task!([W] PoolTask<W>, work_task);

impl<W: ShellWork> PoolTask<W> {
    pub(crate) fn schedule(interp: &Interpreter, work: W) {
        Self::schedule_task(ShellTask::new(interp), work);
    }

    pub(crate) fn schedule_no_ref(interp: &Interpreter, work: W) {
        Self::schedule_task(ShellTask::new_no_ref(interp), work);
    }

    #[track_caller]
    pub(crate) fn schedule_child(parent: &ShellTask, work: W) {
        Self::schedule_task(ShellTask::new_child(parent), work);
    }

    fn schedule_task(task: ShellTask, work: W) {
        log!("ShellTask schedule");
        bun_threading::work_pool::WorkPool::schedule_new(Self {
            work_task: WorkPoolTask::default(),
            task,
            work,
        });
    }
}

impl<W: ShellWork> bun_threading::work_pool::OwnedTask for PoolTask<W> {
    fn run(mut self: Box<Self>) {
        self.work.run_from_thread_pool(&self.task);
        log!("ShellTask onFinish");
        let poster = self.task.take_poster();
        poster.post_intrusive(self, |this| &mut this.task.concurrent_task);
    }
}

impl<W: ShellWork> bun_event_loop::BoxedTask for PoolTask<W> {
    const TAG: bun_event_loop::TaskTag = W::TAG;
    fn release_unrun(self: Box<Self>) {}
    /// See [`ShellTask`]: a step of a shell script always runs.
    fn context(&self) -> bun_event_loop::ContextId {
        bun_event_loop::ContextId::NONE
    }
}

impl<W: ShellWork> MiniTask for PoolTask<W> {
    fn run_from_main_thread(mut self: Box<Self>) {
        log!("ShellTask runFromJS");
        // SAFETY: the interpreter is live (see `ShellTask::interp`), and this runs on its thread.
        let interp = unsafe { self.task.interp.get() };
        let next = interp.with_mut(|interp| self.work.run_from_main_thread(interp));
        drop(self);
        next.run(interp);
    }
}

#[cold]
#[track_caller]
pub(crate) fn unreachable_state(context: &str, state: &str) -> ! {
    panic!(
        "Bun shell has reached an unreachable state \"{}\" in the {} context. This indicates a bug, please open a GitHub issue.",
        state, context
    );
}

/// Creates the interpreter that runs a parsed `Bun.$` script.
pub(crate) fn create_shell_interpreter<'a>(
    cx: &mut JsScope<'a>,
    resolve: JsLocal<'a>,
    reject: JsLocal<'a>,
    parsed_shell_script: JsLocal<'a>,
) -> crate::jsc::JsResult<JsWrapper<'a, ShellInterpreter>> {
    use crate::shell::parsed_shell_script::{self, ParsedShellScript};

    let global = cx.global();
    let parsed_shell_script_js = parsed_shell_script.to_js();
    let parsed_shell_script = parsed_shell_script_js
        .as_class_ref::<ParsedShellScript>()
        .ok_or_else(|| global.throw(format_args!("shell: expected a ParsedShellScript")))?;

    if parsed_shell_script.args.get().is_none() {
        return Err(global.throw(format_args!(
            "shell: shell args is null, this is a bug in Bun. Please file a GitHub issue.",
        )));
    }

    let (shargs, quiet, cwd, export_env) = parsed_shell_script.take();
    let kill_signal = parsed_shell_script.kill_signal.get();
    let killed_by = parsed_shell_script.killed_by.get();

    let cwd_slice = cwd.as_ref().map(|c| c.to_utf8());

    let mut interpreter = match ShellInterpreter::init(
        Host::Js(global),
        shargs,
        export_env.unwrap_or_else(EnvMap::init),
        cwd_slice.as_ref().map(|c| c.slice()),
    ) {
        ShellResult::Ok(i) => i,
        ShellResult::Err(e) => {
            // shargs was consumed by `init` and dropped on its error
            // path; export_env likewise.
            return Err(e.throw_js(global));
        }
    };

    interpreter.quiet = quiet;
    interpreter.default_kill_signal = kill_signal;
    interpreter.with_mut(|interp| interp.killed_by = killed_by);
    interpreter.global_this = Some(global.into());
    interpreter.estimated_size_for_gc = interpreter.memory_cost();

    let this_value = interpreter.into_js(&cx.heap);
    let js_value = this_value.to_js();
    let global = cx.global();
    js::resolve_set_cached(js_value, global, resolve.to_js());
    js::reject_set_cached(js_value, global, reject.to_js());
    if let Some(jsobjs) = parsed_shell_script::js::jsobjs_get_cached(parsed_shell_script_js) {
        js::jsobjs_set_cached(js_value, global, jsobjs);
    }
    let interp = ShellInterpreter::wrapped_by(this_value);
    this_value.set_js_ref_weak();
    interp.keep_alive.ref_(global.bun_vm().loop_ctx());
    bun_analytics::features::shell.fetch_add(1, Ordering::Relaxed);
    Ok(this_value)
}
