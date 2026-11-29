//! `test` and `[`: test(1) of POSIX, with the primaries and the grammar of the bash builtin.
//!
//! Exit code 0 is true, 1 is false and 2 is an expression that cannot be read. Strings, integers,
//! variables and terminals are decided while the arguments are parsed. What is left asks its files
//! on the thread pool, all of them in one hop.

use core::cmp::Ordering;
use core::fmt;

use bstr::BStr;
use bun_core::strings;
use bun_sys::{S, Stat};

use crate::node::fs::stat_embedded_shell_operand;
use crate::shell::ExitCode;
use crate::shell::builtin::{Arg, Builtin, IoKind, Kind};
use crate::shell::interpreter::{
    Interpreter, NodeId, PoolTask, ShellExecEnv, ShellTask, ShellWork, shell_access, shell_lstatat,
    shell_statat,
};
use crate::shell::yield_::Yield;

const UNREADABLE: ExitCode = 2;

pub(crate) fn start(interp: &mut Interpreter, cmd: NodeId, args: &[Arg], kind: Kind) -> Yield {
    let fail = |interp: &mut Interpreter, error: SyntaxError<'_>| {
        let message = kind.message(format_args!("{error}\n"));
        Builtin::finish(interp, cmd, IoKind::Stderr, &message, UNREADABLE)
    };
    let (args, closing) = match (kind, args) {
        (Kind::Bracket, [args @ .., closing]) if closing == b"]" => (args, Some(&closing[..])),
        (Kind::Bracket, _) => return fail(interp, SyntaxError::MissingBracket),
        (_, args) => (args, None),
    };
    let mut parser = Parser {
        args,
        closing,
        pos: 0,
        depth: 0,
        probes: Vec::new(),
        builtin: Builtin::of(interp, cmd),
        shell: Builtin::shell(interp, cmd),
    };
    match parser.parse() {
        Err(error) => fail(interp, error),
        Ok(Expr::Const(holds)) => Builtin::done(interp, cmd, exit_code(holds)),
        Ok(expr) => {
            let task = ShellTestTask {
                cmd,
                expr,
                probes: parser.probes,
                cwd_fd: Builtin::cwd(interp, cmd),
            };
            PoolTask::schedule(interp, task);
            Yield::suspended()
        }
    }
}

fn exit_code(holds: bool) -> ExitCode {
    ExitCode::from(!holds)
}

enum Expr {
    Const(bool),
    /// What `probes[_]` finds.
    Probe(usize),
    Not(Box<Expr>),
    /// Terms with `-a` between them.
    All(Vec<Expr>),
    /// Terms with `-o` between them.
    Any(Vec<Expr>),
}

impl Expr {
    fn not(self) -> Expr {
        match self {
            Expr::Const(holds) => Expr::Const(!holds),
            Expr::Not(expr) => *expr,
            expr => Expr::Not(Box::new(expr)),
        }
    }

    /// `terms` with `-o` between them if `any`, and with `-a` if not.
    fn join(mut terms: Vec<Expr>, any: bool) -> Expr {
        let decides = |term: &Expr| matches!(term, Expr::Const(holds) if *holds == any);
        if terms.iter().any(decides) {
            return Expr::Const(any);
        }
        terms.retain(|term| !matches!(term, Expr::Const(_)));
        match terms.len() {
            0 => Expr::Const(!any),
            1 => terms.swap_remove(0),
            _ if any => Expr::Any(terms),
            _ => Expr::All(terms),
        }
    }

    fn holds(&self, probe: &impl Fn(usize) -> bool) -> bool {
        match self {
            &Expr::Const(holds) => holds,
            &Expr::Probe(index) => probe(index),
            Expr::Not(expr) => !expr.holds(probe),
            Expr::All(terms) => terms.iter().all(|term| term.holds(probe)),
            Expr::Any(terms) => terms.iter().any(|term| term.holds(probe)),
        }
    }
}

/// A unary primary that stat(2) answers, or lstat(2) for `Symlink`.
#[derive(Clone, Copy)]
enum FileTest {
    Exists,
    Regular,
    Directory,
    Block,
    Character,
    Fifo,
    Socket,
    Symlink,
    NonEmpty,
    SetUserId,
    SetGroupId,
    Sticky,
    OwnedByUser,
    OwnedByGroup,
    ModifiedSinceRead,
}

#[derive(Clone, Copy)]
enum PairTest {
    NewerThan,
    OlderThan,
    SameFile,
}

#[derive(Clone, Copy)]
enum Ask {
    File(FileTest),
    /// `-r`, `-w` and `-x`, with the mode that access(2) takes.
    Access(i32),
    Pair(PairTest),
}

/// A primary that asks the file system.
struct Probe {
    ask: Ask,
    /// NUL-terminated. The second one is the right side of a `Pair`, and empty for the rest.
    paths: [Vec<u8>; 2],
    /// From the pool. `None` for a file that is not there, and for a path that was not asked.
    stats: [Option<Stat>; 2],
    /// From the pool, for `Access`.
    granted: bool,
}

impl Probe {
    fn operand(&self, index: usize) -> &[u8] {
        let path = &self.paths[index];
        path.strip_suffix(b"\0").unwrap_or(path)
    }

    fn run(&mut self, cwd_fd: bun_sys::Fd) {
        let path = |index: usize| bun_core::ZStr::from_slice_with_nul(&self.paths[index]);
        match self.ask {
            Ask::File(FileTest::Symlink) => self.stats[0] = shell_lstatat(cwd_fd, path(0)).ok(),
            Ask::File(_) => self.stats[0] = shell_statat(cwd_fd, path(0)).ok(),
            Ask::Access(mode) => {
                self.granted = shell_access(cwd_fd, path(0), mode);
                // `holds` has to know a file that is not there from one that refuses.
                if !self.granted {
                    self.stats[0] = shell_statat(cwd_fd, path(0)).ok();
                }
            }
            Ask::Pair(_) => {
                self.stats = [0, 1].map(|index| shell_statat(cwd_fd, path(index)).ok());
            }
        }
    }

    fn holds(&self, cwd: &[u8]) -> bool {
        // What the disk lacks, a standalone executable may hold.
        let embedded = [0, 1].map(|index| match (&self.stats[index], self.operand(index)) {
            (None, operand) if !operand.is_empty() && !self.granted => {
                stat_embedded_shell_operand(cwd, operand)
            }
            _ => None,
        });
        let [first, second] =
            [0, 1].map(|index| self.stats[index].as_ref().or(embedded[index].as_ref()));
        match self.ask {
            Ask::File(test) => first.is_some_and(|st| match test {
                FileTest::Exists => true,
                FileTest::Regular => S::ISREG(mode(st)),
                FileTest::Directory => S::ISDIR(mode(st)),
                FileTest::Block => S::ISBLK(mode(st)),
                FileTest::Character => S::ISCHR(mode(st)),
                FileTest::Fifo => S::ISFIFO(mode(st)),
                FileTest::Socket => S::ISSOCK(mode(st)),
                FileTest::Symlink => S::ISLNK(mode(st)),
                FileTest::NonEmpty => st.st_size > 0,
                FileTest::SetUserId => mode(st) & S::ISUID != 0,
                FileTest::SetGroupId => mode(st) & S::ISGID != 0,
                FileTest::Sticky => mode(st) & S::ISVTX != 0,
                FileTest::OwnedByUser => owned_by_user(st),
                FileTest::OwnedByGroup => owned_by_group(st),
                FileTest::ModifiedSinceRead => modified(st).order(&bun_sys::stat_atime(st)).is_gt(),
            }),
            // As `fs.access()` answers for what the executable holds: a file can be read, and a
            // folder can be read and searched.
            Ask::Access(access) => {
                self.granted
                    || embedded[0].as_ref().is_some_and(|st| match access {
                        bun_sys::posix::R_OK => true,
                        bun_sys::posix::X_OK => S::ISDIR(mode(st)),
                        _ => false,
                    })
            }
            Ask::Pair(PairTest::NewerThan) => match (first, second) {
                (Some(a), Some(b)) => modified(a).order(&modified(b)).is_gt(),
                (a, _) => a.is_some(),
            },
            Ask::Pair(PairTest::OlderThan) => match (first, second) {
                (Some(a), Some(b)) => modified(a).order(&modified(b)).is_lt(),
                (a, b) => a.is_none() && b.is_some(),
            },
            Ask::Pair(PairTest::SameFile) => match (first, second) {
                (Some(a), Some(b)) => a.st_dev == b.st_dev && a.st_ino == b.st_ino,
                _ => false,
            },
        }
    }
}

fn mode(st: &Stat) -> bun_sys::Mode {
    st.st_mode as bun_sys::Mode
}

fn modified(st: &Stat) -> bun_sys::Timespec {
    bun_sys::stat_mtime(st)
}

#[cfg(unix)]
fn owned_by_user(st: &Stat) -> bool {
    st.st_uid == bun_sys::c::geteuid()
}

#[cfg(unix)]
fn owned_by_group(st: &Stat) -> bool {
    st.st_gid == bun_sys::c::getegid()
}

/// Windows has no user and group IDs to compare: a file that is there passes.
#[cfg(windows)]
fn owned_by_user(_: &Stat) -> bool {
    true
}

#[cfg(windows)]
fn owned_by_group(_: &Stat) -> bool {
    true
}

pub(crate) struct ShellTestTask {
    cmd: NodeId,
    expr: Expr,
    probes: Vec<Probe>,
    cwd_fd: bun_sys::Fd,
}

impl ShellWork for ShellTestTask {
    const TAG: bun_event_loop::TaskTag = bun_event_loop::task_tag::ShellTestTask;

    fn run_from_thread_pool(&mut self, _: &ShellTask) {
        for probe in &mut self.probes {
            probe.run(self.cwd_fd);
        }
    }

    fn run_from_main_thread(&mut self, interp: &mut Interpreter) -> Yield {
        let cwd = Builtin::shell(interp, self.cmd).cwd();
        let holds = self.expr.holds(&|index| self.probes[index].holds(cwd));
        Builtin::done(interp, self.cmd, exit_code(holds))
    }
}

enum SyntaxError<'a> {
    MissingBracket,
    ArgumentExpected,
    TooManyArguments,
    Unexpected(&'a [u8]),
    UnaryOperatorExpected(&'a [u8]),
    BinaryOperatorExpected(&'a [u8]),
    IntegerExpected(&'a [u8]),
    ParenExpected(Option<&'a [u8]>),
    TooDeep,
}

impl fmt::Display for SyntaxError<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match *self {
            SyntaxError::MissingBracket => f.write_str("missing ']'"),
            SyntaxError::ArgumentExpected => f.write_str("argument expected"),
            SyntaxError::TooManyArguments => f.write_str("too many arguments"),
            SyntaxError::Unexpected(arg) => {
                write!(f, "syntax error: '{}' unexpected", BStr::new(arg))
            }
            SyntaxError::UnaryOperatorExpected(arg) => {
                write!(f, "{}: unary operator expected", BStr::new(arg))
            }
            SyntaxError::BinaryOperatorExpected(arg) => {
                write!(f, "{}: binary operator expected", BStr::new(arg))
            }
            SyntaxError::IntegerExpected(arg) => {
                write!(f, "{}: integer expression expected", BStr::new(arg))
            }
            SyntaxError::ParenExpected(None) => f.write_str("')' expected"),
            SyntaxError::ParenExpected(Some(found)) => {
                write!(f, "')' expected, found {}", BStr::new(found))
            }
            SyntaxError::TooDeep => f.write_str("expression recursion level exceeded"),
        }
    }
}

type Parsed<'a> = Result<Expr, SyntaxError<'a>>;

/// How deep parentheses nest. Each pair is a recursion of the parser, and of what reads and drops
/// the expression after it.
const MAX_DEPTH: u32 = 128;

/// The parser of `test.c` in bash 5.2, function for function. It reads an expression of up to
/// four arguments by their count, as POSIX says, and a longer one by the grammar
///
/// ```text
/// or      := and { -o and }
/// and     := term { -a term }
/// term    := { ! } primary
/// primary := ( or ) | operand operator operand | -operator operand | operand
/// ```
///
/// What an argument is depends on where it is and on the arguments around it, never on what a
/// primary finds: `-a` is a primary in `-a file` and joins two terms in `x -a y`.
struct Parser<'a, 's> {
    args: &'a [Arg],
    /// The `]` of `[`, which is what an expression that ends too early finds.
    closing: Option<&'a [u8]>,
    pos: usize,
    depth: u32,
    probes: Vec<Probe>,
    builtin: &'s Builtin,
    shell: &'s ShellExecEnv<'s>,
}

impl<'a> Parser<'a, '_> {
    fn arg(&self, at: usize) -> &'a [u8] {
        &self.args[at]
    }

    fn peek(&self) -> Option<&'a [u8]> {
        self.args.get(self.pos).map(|arg| &arg[..])
    }

    /// Steps over an argument that something has to follow.
    fn advance(&mut self) -> Result<(), SyntaxError<'a>> {
        self.pos += 1;
        match self.pos < self.args.len() {
            true => Ok(()),
            false => Err(SyntaxError::ArgumentExpected),
        }
    }

    fn parse(&mut self) -> Parsed<'a> {
        let expr = match self.args.len() {
            0 => Expr::Const(false),
            1 => {
                self.pos = 1;
                Expr::Const(!self.arg(0).is_empty())
            }
            2 => self.two_arguments()?,
            3 => self.three_arguments()?,
            4 if self.arg(0) == b"!" => {
                self.pos = 1;
                self.three_arguments()?.not()
            }
            4 if self.arg(0) == b"(" && self.arg(3) == b")" => {
                self.pos = 1;
                self.two_arguments()?
            }
            _ => self.or()?,
        };
        match self.peek() {
            None => Ok(expr),
            Some(arg) if arg.starts_with(b"-") => Err(SyntaxError::Unexpected(arg)),
            Some(_) => Err(SyntaxError::TooManyArguments),
        }
    }

    /// The arguments at `pos` and after it. The caller has checked that there are two, and
    /// they are the last ones or a `)` follows them.
    fn two_arguments(&mut self) -> Parsed<'a> {
        let (first, second) = (self.arg(self.pos), self.arg(self.pos + 1));
        let expr = if first == b"!" {
            Expr::Const(second.is_empty())
        } else if is_unary_operator(first) {
            self.unary_operator()?
        } else {
            return Err(SyntaxError::UnaryOperatorExpected(first));
        };
        self.pos = self.args.len();
        Ok(expr)
    }

    /// The last three arguments.
    fn three_arguments(&mut self) -> Parsed<'a> {
        let [first, middle, last] = [0, 1, 2].map(|offset| self.arg(self.pos + offset));
        let expr = if is_binary_operator(middle) {
            self.binary_operator()?
        } else if middle == b"-a" {
            Expr::Const(!first.is_empty() && !last.is_empty())
        } else if middle == b"-o" {
            Expr::Const(!first.is_empty() || !last.is_empty())
        } else if first == b"!" {
            self.pos += 1;
            self.two_arguments()?.not()
        } else if first == b"(" && last == b")" {
            // The one place where bash reads more: any argument that starts with `(`, and any
            // that starts with `)`.
            Expr::Const(!middle.is_empty())
        } else {
            return Err(SyntaxError::BinaryOperatorExpected(middle));
        };
        self.pos = self.args.len();
        Ok(expr)
    }

    fn or(&mut self) -> Parsed<'a> {
        let first = self.and()?;
        if !matches!(self.peek(), Some(b"-o")) {
            return Ok(first);
        }
        let mut terms = vec![first];
        while matches!(self.peek(), Some(b"-o")) {
            self.pos += 1;
            terms.push(self.and()?);
        }
        Ok(Expr::join(terms, true))
    }

    fn and(&mut self) -> Parsed<'a> {
        let first = self.term()?;
        if !matches!(self.peek(), Some(b"-a")) {
            return Ok(first);
        }
        let mut terms = vec![first];
        while matches!(self.peek(), Some(b"-a")) {
            self.pos += 1;
            terms.push(self.term()?);
        }
        Ok(Expr::join(terms, false))
    }

    fn term(&mut self) -> Parsed<'a> {
        let mut negated = false;
        while matches!(self.peek(), Some(b"!")) {
            self.advance()?;
            negated = !negated;
        }
        let primary = self.primary()?;
        Ok(if negated { primary.not() } else { primary })
    }

    fn primary(&mut self) -> Parsed<'a> {
        let Some(arg) = self.peek() else {
            return Err(SyntaxError::ArgumentExpected);
        };
        if arg == b"(" {
            self.advance()?;
            if self.depth >= MAX_DEPTH || !bun_core::StackCheck::init().is_safe_to_recurse() {
                return Err(SyntaxError::TooDeep);
            }
            self.depth += 1;
            let inner = self.or()?;
            self.depth -= 1;
            return match self.peek() {
                Some(b")") => {
                    self.pos += 1;
                    Ok(inner)
                }
                found => Err(SyntaxError::ParenExpected(found.or(self.closing))),
            };
        }
        let left = self.args.len() - self.pos;
        if left >= 3 && is_binary_operator(self.arg(self.pos + 1)) {
            return self.binary_operator();
        }
        // An operator that nothing follows is a string.
        if left >= 2 && is_unary_operator(arg) {
            return self.unary_operator();
        }
        self.pos += 1;
        Ok(Expr::Const(!arg.is_empty()))
    }

    /// The three arguments at `pos`, the one in the middle being a binary operator.
    fn binary_operator(&mut self) -> Parsed<'a> {
        let [left, operator, right] = [0, 1, 2].map(|offset| self.arg(self.pos + offset));
        self.pos += 3;
        let compare =
            |holds: fn(Ordering) -> bool| match (Integer::parse(left), Integer::parse(right)) {
                (Some(left), Some(right)) => Ok(Expr::Const(holds(left.order(&right)))),
                (None, _) => Err(SyntaxError::IntegerExpected(left)),
                (_, None) => Err(SyntaxError::IntegerExpected(right)),
            };
        match operator {
            b"=" | b"==" => Ok(Expr::Const(left == right)),
            b"!=" => Ok(Expr::Const(left != right)),
            // By byte, whatever the locale.
            b"<" => Ok(Expr::Const(left < right)),
            b">" => Ok(Expr::Const(left > right)),
            b"-eq" => compare(Ordering::is_eq),
            b"-ne" => compare(Ordering::is_ne),
            b"-lt" => compare(Ordering::is_lt),
            b"-le" => compare(Ordering::is_le),
            b"-gt" => compare(Ordering::is_gt),
            b"-ge" => compare(Ordering::is_ge),
            b"-nt" => Ok(self.probe(Ask::Pair(PairTest::NewerThan), left, right)),
            b"-ot" => Ok(self.probe(Ask::Pair(PairTest::OlderThan), left, right)),
            _ => Ok(self.probe(Ask::Pair(PairTest::SameFile), left, right)),
        }
    }

    /// The argument at `pos` is a unary operator, and another argument follows it.
    fn unary_operator(&mut self) -> Parsed<'a> {
        let operator = self.arg(self.pos)[1];
        let operand = self.arg(self.pos + 1);
        if operator == b't' {
            // It takes what follows only if that is a number for bash.
            let fd = Integer::parse(operand).filter(|fd| fd.fits_bash(operand));
            self.pos += 1 + usize::from(fd.is_some());
            let fd = fd.as_ref().and_then(Integer::standard_fd);
            let is_terminal = fd.is_some_and(|fd| self.builtin.is_terminal(fd));
            return Ok(Expr::Const(is_terminal));
        }
        self.pos += 2;
        let ask = match operator {
            b'n' => return Ok(Expr::Const(!operand.is_empty())),
            b'z' => return Ok(Expr::Const(operand.is_empty())),
            b'v' => return Ok(Expr::Const(self.is_set(operand))),
            // The shell has no options to set and no name references.
            b'o' | b'R' => return Ok(Expr::Const(false)),
            b'a' | b'e' => Ask::File(FileTest::Exists),
            b'f' => Ask::File(FileTest::Regular),
            b'd' => Ask::File(FileTest::Directory),
            b'b' => Ask::File(FileTest::Block),
            b'c' => Ask::File(FileTest::Character),
            b'p' => Ask::File(FileTest::Fifo),
            b'S' => Ask::File(FileTest::Socket),
            b'h' | b'L' => Ask::File(FileTest::Symlink),
            b's' => Ask::File(FileTest::NonEmpty),
            b'u' => Ask::File(FileTest::SetUserId),
            b'g' => Ask::File(FileTest::SetGroupId),
            b'k' => Ask::File(FileTest::Sticky),
            b'O' => Ask::File(FileTest::OwnedByUser),
            b'G' => Ask::File(FileTest::OwnedByGroup),
            b'N' => Ask::File(FileTest::ModifiedSinceRead),
            b'r' => Ask::Access(bun_sys::posix::R_OK),
            b'w' => Ask::Access(bun_sys::posix::W_OK),
            _ => Ask::Access(bun_sys::posix::X_OK),
        };
        Ok(self.probe(ask, operand, b""))
    }

    /// `name=value`, `export name=value`, or `name=value` in front of this command.
    fn is_set(&self, name: &[u8]) -> bool {
        let shell = self.shell;
        [&shell.cmd_local_env, &shell.shell_env, &shell.export_env]
            .iter()
            .any(|variables| variables.get(name).is_some())
    }

    fn probe(&mut self, ask: Ask, first: &[u8], second: &[u8]) -> Expr {
        let nul_terminated = |path: &[u8]| [path, &b"\0"[..]].concat();
        self.probes.push(Probe {
            ask,
            paths: [nul_terminated(first), nul_terminated(second)],
            stats: [None, None],
            granted: false,
        });
        Expr::Probe(self.probes.len() - 1)
    }
}

/// The letters of bash's `test_unop`.
fn is_unary_operator(arg: &[u8]) -> bool {
    matches!(arg, [b'-', letter] if strings::contains_char(b"abcdefghknoprstuvwxzGLNORS", *letter))
}

const BINARY_OPERATORS: [&[u8]; 14] = [
    b"=", b"==", b"!=", b"<", b">", b"-eq", b"-ne", b"-lt", b"-le", b"-gt", b"-ge", b"-nt", b"-ot",
    b"-ef",
];

fn is_binary_operator(arg: &[u8]) -> bool {
    BINARY_OPERATORS.contains(&arg)
}

/// An operand of `-eq` and the like, and of `-t`: decimal digits with an optional sign in front
/// and white space around them. bash reads 64 bits of it. test(1) of GNU compares digits of any
/// number, and so does this, for the expressions that ran with the program of the system.
struct Integer<'a> {
    /// Not for zero.
    negative: bool,
    /// Without leading zeros, so none for zero.
    digits: &'a [u8],
}

impl<'a> Integer<'a> {
    fn parse(operand: &'a [u8]) -> Option<Integer<'a>> {
        // isspace(3) of the C locale.
        let is_space = |byte: &&u8| matches!(byte, b' ' | b'\t'..=b'\r');
        let leading = operand.iter().take_while(is_space).count();
        let trailing = operand[leading..].iter().rev().take_while(is_space).count();
        let (negative, digits) = match &operand[leading..operand.len() - trailing] {
            [b'-', digits @ ..] => (true, digits),
            [b'+', digits @ ..] => (false, digits),
            digits => (false, digits),
        };
        if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
            return None;
        }
        let zeros = digits.iter().take_while(|digit| **digit == b'0').count();
        let digits = &digits[zeros..];
        Some(Integer {
            negative: negative && !digits.is_empty(),
            digits,
        })
    }

    /// Whether bash reads `operand`, which this is, as a number: 64 bits, and no line end behind
    /// the digits.
    fn fits_bash(&self, operand: &[u8]) -> bool {
        let largest: &[u8] = match self.negative {
            true => b"9223372036854775808",
            false => b"9223372036854775807",
        };
        let fits = (self.digits.len(), self.digits) <= (largest.len(), largest);
        let is_blank = |byte: &&u8| matches!(byte, b' ' | b'\t');
        let blanks = operand.iter().rev().take_while(is_blank).count();
        fits && operand[..operand.len() - blanks]
            .last()
            .is_some_and(u8::is_ascii_digit)
    }

    /// The value, if it is one of the three descriptors that a command starts with.
    fn standard_fd(&self) -> Option<u8> {
        match (self.negative, self.digits) {
            (false, []) => Some(0),
            (false, [digit @ (b'1' | b'2')]) => Some(digit - b'0'),
            _ => None,
        }
    }

    fn order(&self, other: &Integer<'_>) -> Ordering {
        let by_size = |a: &[u8], b: &[u8]| a.len().cmp(&b.len()).then_with(|| a.cmp(b));
        match (self.negative, other.negative) {
            (false, false) => by_size(self.digits, other.digits),
            (true, true) => by_size(other.digits, self.digits),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
        }
    }
}
