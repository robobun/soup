//! Word expansion: tilde, variable, parameter, command substitution,
//! arithmetic, brace, and glob.
//!
//! If a word contains command substitution or glob expansion syntax then it
//! needs to be evaluated at runtime — this state node walks the atom and
//! produces zero or more output strings.

use crate::shell::ast;
use crate::shell::interpreter::{
    EnvId, Interpreter, LoopJump, LoopJumpKind, Node, NodeId, ShellExecEnv, StateKind, VarArgv, log,
};
use crate::shell::io::{IO, InKind, OutKind};
use crate::shell::states::assigns::AssignCtx;
use crate::shell::states::base::Base;
use crate::shell::states::script::Script;
use crate::shell::yield_::Yield;
use crate::shell::{EnvStr, ExitCode, ShellErr};
use bun_shell_parser::{arith, pattern};

pub(crate) struct Expansion<'a> {
    pub(crate) base: Base,
    pub node: &'a ast::Atom<'a>,
    pub(crate) state: ExpansionState,
    /// Index of the next sub-atom to expand. For `Atom::Simple` this is 0/1;
    /// for `Atom::Compound` it walks `c.atoms`.
    pub(crate) word_idx: u32,
    /// Output sink the parent provided. The parent is reachable via
    /// `base.parent`, so the sink is just a buffer the parent reads back on
    /// `child_done`.
    pub out: ExpansionOut,
    /// Working buffer for the *current* word being assembled. When a word
    /// boundary is hit (IFS split / glob result), it is flushed into `out`
    /// via `push_current_out`.
    pub(crate) current_out: Vec<u8>,
    /// Byte offsets in `current_out` written by literal metacharacter atoms
    /// (`Asterisk`/`DoubleAsterisk`/`BraceBegin`/`Comma`/`BraceEnd`). Only
    /// these positions may act as pattern syntax in `do_brace_expand` or
    /// `transition_to_glob_state`; metacharacter bytes from any other source
    /// (JS interpolation, quoted text, `$var`, command substitution) are data
    /// and must not change the expansion structure or broaden the glob.
    pub(crate) meta_offsets: Vec<u32>,
    /// The node in flight: the `Script` of a `$(...)`, or the `Expansion` of
    /// the expression of a `$((...))` or of the word of a `${...}`.
    pub(crate) child: Option<NodeId>,
    /// Whether the in-flight command substitution was `"$(...)"` (no IFS
    /// splitting on its result). Only meaningful while `state == CmdSubst`.
    pub(crate) cmd_subst_quoted: bool,
    /// The atom is an assignment value (`A=v`, `export A=v`), so
    /// command-substitution output is not field split (POSIX 2.9.1).
    pub(crate) assign_ctx: bool,
    /// The atom is the expression of a `$((...))`. What an expansion adds to
    /// it is data: a number, see `arith::operand`.
    pub(crate) arith: bool,
    /// Set when a `""`/`''` literal
    /// was seen so an *empty* expansion is still pushed as an argv word.
    /// Without this, `$unset` and `""` are indistinguishable in
    /// [`ExpansionOut`] (both → `buf=[], bounds=[]`) and Cmd would push an
    /// empty arg for unset vars — diverging from POSIX field-splitting.
    pub(crate) has_quoted_empty: bool,
    earlier_fields: EarlierFields,
    /// The atom is the word of a `${NAME<op>word}`, and the parent is the
    /// `Expansion` of that form, which takes what this one writes: the end of
    /// the walk flushes nothing.
    word: Option<Word>,
    /// Exit code of a sole-command-substitution arg — propagated to `Cmd`
    /// so `$(false)` as argv0 fails.
    pub(crate) out_exit_code: ExitCode,
}

/// What became of the fields that ended before the one in `current_out`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum EarlierFields {
    /// No field ended.
    None,
    /// No field ended, and the atom starts with a `~` that the walk left
    /// out: it goes in front of the first field when that one ends.
    NoneAfterTilde,
    /// Each had no bytes and no `""`, so that `out` has no field.
    Empty,
    /// A field is in `out`. `has_quoted_empty` is then of the field in `current_out`.
    InOut,
}

/// How the word of a `${NAME<op>word}` is walked.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Word {
    /// The word of a `-` or a `+` goes on with the argument that its form is
    /// in: it starts with what the parent has written, and the parent takes
    /// that back. Unquoted blanks in the word end an argument.
    Fields,
    /// As `Fields`, where the form is one string (in double quotes, in an
    /// assignment value, in `[[ ]]`, in `$((...))`): blanks are text.
    Text,
    /// A string for the form: what a `=` assigns, the message of a `?`, the
    /// pattern of a `#` or a `%`. Blanks are text.
    Value,
}

#[derive(Default, strum::IntoStaticStr)]
pub enum ExpansionState {
    #[default]
    Idle,
    Walking,
    CmdSubst,
    /// The expression of a `$((...))` is being expanded.
    Arith,
    /// The word of a `${NAME<op>word}` is being expanded. With where the form
    /// starts in `current_out`.
    Param(u32),
    /// The script of a `$(...)` is done with this status, and jobs that it
    /// launched (`cmd &`) still write to its output.
    CmdSubstJobs(ExitCode),
    Glob,
    BraceExpand,
    Done,
    /// The parent inspects this on
    /// `child_done(_, 1)` to print the message.
    Err(Box<ShellErr>),
}

#[derive(Default)]
pub(crate) struct ExpansionOut {
    pub(crate) buf: Vec<u8>,
    /// Word boundaries within `buf` (for IFS splitting / glob results).
    pub(crate) bounds: Vec<u32>,
    /// Set when the atom is a sole `$(…)`
    /// that exited non-zero, so [`Cmd::child_done`] can propagate it as the
    /// command's exit code when that substitution was argv0 and argv is
    /// otherwise empty.
    pub(crate) out_exit_code: ExitCode,
    /// When `buf`/`bounds` are both
    /// empty, this distinguishes `""` (push one empty arg) from `$unset`
    /// (push no arg). See [`Expansion::has_quoted_empty`].
    pub(crate) has_quoted_empty: bool,
}

// An `Expansion` is the largest state of the interpreter: every node has its size.
const _: () = assert!(size_of::<Expansion<'static>>() == 160);

impl<'a> Expansion<'a> {
    pub(crate) fn init(
        interp: &mut Interpreter<'a>,
        shell: EnvId,
        node: &'a ast::Atom<'a>,
        parent: NodeId,
        assign_ctx: bool,
    ) -> NodeId {
        interp.alloc_node(Node::Expansion(Expansion {
            base: Base::new(parent, shell),
            node,
            state: ExpansionState::Idle,
            word_idx: 0,
            out: ExpansionOut::default(),
            current_out: Vec::new(),
            meta_offsets: Vec::new(),
            child: None,
            cmd_subst_quoted: false,
            assign_ctx,
            arith: false,
            has_quoted_empty: false,
            earlier_fields: EarlierFields::None,
            word: None,
            out_exit_code: 0,
        }))
    }

    pub(crate) fn start(_interp: &Interpreter, this: NodeId) -> Yield {
        Yield::Next(this)
    }

    /// Walks the
    /// atom, appending no-IO expansions to `current_out` and yielding to a
    /// child `Script` whenever a `$(...)` is encountered. Re-entered after
    /// `child_done` advances `word_idx`.
    pub(crate) fn next(interp: &mut Interpreter, this: NodeId) -> Yield {
        'walk: loop {
            let me = interp.nodes[this.idx()].as_expansion_mut();
            match me.state {
                ExpansionState::Idle => {
                    me.state = ExpansionState::Walking;
                    continue;
                }
                ExpansionState::CmdSubst
                | ExpansionState::CmdSubstJobs(_)
                | ExpansionState::Arith
                | ExpansionState::Param(_)
                | ExpansionState::Glob => {
                    // Re-entered while a child is in flight.
                    return Yield::suspended();
                }
                ExpansionState::BraceExpand => {
                    Self::do_brace_expand(me);
                    // brace + glob composes: after pushing the literal brace
                    // variants, glob the original pattern. The normal glob path likewise calls
                    // `transition_to_glob_state` directly (see below).
                    if matches!(me.state, ExpansionState::Glob) {
                        return Self::transition_to_glob_state(interp, this);
                    }
                    continue;
                }
                ExpansionState::Done | ExpansionState::Err(_) => break,
                ExpansionState::Walking => {}
            }

            let atom = me.node;
            let atoms_len = atom.atoms_len();
            // Leading `~` in a compound is skipped during the walk and
            // post-processed below. In the word of a `${...}` the parser made
            // a `Tilde` only of one that is the home directory.
            let leading_tilde = matches!(atom, ast::Atom::Compound(c)
                if c.atoms.first().is_some_and(|a| matches!(a, ast::SimpleAtom::Tilde)))
                && me.word.is_none();
            if me.word_idx == 0 && leading_tilde {
                me.word_idx = 1;
                me.earlier_fields = EarlierFields::NoneAfterTilde;
            }

            while me.word_idx < atoms_len {
                let simple: &ast::SimpleAtom = match atom {
                    ast::Atom::Simple(s) => s,
                    ast::Atom::Compound(c) => &c.atoms[me.word_idx as usize],
                };
                let start = me.current_out.len();
                let needs_child = Self::expand_simple_no_io(
                    &interp.envs[me.base.shell],
                    simple,
                    &mut me.current_out,
                    &mut me.meta_offsets,
                    &mut me.has_quoted_empty,
                    true,
                    &mut interp.var_argv,
                );
                if !needs_child {
                    if me.arith
                        && !matches!(simple, ast::SimpleAtom::Text(_))
                        && !Self::splice_arith_operand(me, start)
                    {
                        break;
                    }
                    me.word_idx += 1;
                    continue;
                }
                let sub = match simple {
                    ast::SimpleAtom::CmdSubst(sub) => sub,
                    // ── Arithmetic: the expression is a word of its own. Once
                    //    it is expanded, `arith_expanded` evaluates it.
                    ast::SimpleAtom::Arith(expression) => {
                        me.state = ExpansionState::Arith;
                        let shell = me.base.shell;
                        let child = Expansion::init(interp, shell, *expression, this, true);
                        interp.as_expansion_mut(child).arith = true;
                        interp.as_expansion_mut(this).child = Some(child);
                        return Expansion::start(interp, child);
                    }
                    ast::SimpleAtom::Param(param) => {
                        match Expansion::expand_param(interp, this, *param) {
                            Some(word_started) => return word_started,
                            None => continue 'walk,
                        }
                    }
                    ast::SimpleAtom::ParamSpace(blanks) => {
                        if me.word == Some(Word::Fields) {
                            Self::end_field(me, &interp.envs[me.base.shell]);
                        } else {
                            me.current_out.extend_from_slice(blanks);
                        }
                        me.word_idx += 1;
                        continue;
                    }
                    ast::SimpleAtom::Var(_)
                    | ast::SimpleAtom::VarArgv(_)
                    | ast::SimpleAtom::Text(_)
                    | ast::SimpleAtom::QuotedEmpty
                    | ast::SimpleAtom::Asterisk
                    | ast::SimpleAtom::DoubleAsterisk
                    | ast::SimpleAtom::BraceBegin
                    | ast::SimpleAtom::BraceEnd
                    | ast::SimpleAtom::Comma
                    | ast::SimpleAtom::Tilde => {
                        unreachable!("`expand_simple_no_io` expands these")
                    }
                };
                // ── Command substitution: spawn a Script with stdout piped
                //    into a fresh owned buffer.
                let quoted = sub.quoted;
                me.state = ExpansionState::CmdSubst;
                me.cmd_subst_quoted = quoted;

                let shell = match interp.envs[me.base.shell].dupe_for_subshell() {
                    Ok(duped) => interp.envs.insert(this, duped),
                    Err(e) => return Yield::Throw(this, ShellErr::new_sys(&e)),
                };
                let io = IO {
                    // A job (`cmd &`) does not read the stdin of the script.
                    stdin: if interp.envs[shell].background {
                        InKind::Ignore
                    } else {
                        interp.root_io().stdin.clone()
                    },
                    stdout: OutKind::Pipe(shell),
                    stderr: match &interp.root_io().stderr {
                        OutKind::Pipe(_) => OutKind::Pipe(shell),
                        stderr => stderr.clone(),
                    },
                };
                let script = Script::init(interp, shell, sub.script, this, io);
                interp.as_expansion_mut(this).child = Some(script);
                return Script::start(interp, script);
            }

            if matches!(me.state, ExpansionState::Err(_)) {
                continue;
            }

            // All sub-atoms expanded. For most atoms no field ended before the
            // end of the walk, no `~` waits for its field, and the atom is not
            // the word of a `${...}`.
            let is_one_field = me.earlier_fields == EarlierFields::None && me.word.is_none();
            if !is_one_field {
                if me.word.is_some() {
                    me.state = ExpansionState::Done;
                    continue;
                }
                // Post-process leading tilde.
                if me.earlier_fields == EarlierFields::NoneAfterTilde {
                    me.earlier_fields = EarlierFields::None;
                    let home = interp.envs[me.base.shell].get_homedir();
                    Self::apply_leading_tilde(me, home, atom.has_expansion());
                }
            }
            // Brace expansion
            // first, then glob, else flush as a single word.
            if atom.has_brace_expansion() {
                me.state = ExpansionState::BraceExpand;
                continue;
            }
            if atom.has_glob_expansion() {
                return Self::transition_to_glob_state(interp, this);
            }
            if is_one_field {
                me.out.buf.append(&mut me.current_out);
                me.meta_offsets.clear();
            } else {
                Self::push_current_out(me);
            }
            me.state = ExpansionState::Done;
        }
        let parent = interp.as_expansion(this).base.parent;
        let exit: ExitCode = if matches!(interp.as_expansion(this).state, ExpansionState::Err(_)) {
            1
        } else {
            0
        };
        interp.child_done(parent, this, exit)
    }

    /// Puts the leading `~`, which the walk left out, in front of the field
    /// in `current_out`.
    #[inline(always)] // `next` runs this for each word with a leading `~`, and `end_field` is a second caller.
    fn apply_leading_tilde(me: &mut Expansion, home: &[u8], has_expansion: bool) {
        let len_before = me.current_out.len();
        match me.current_out.first() {
            Some(&first) if bun_paths::is_sep(first) => {
                me.current_out.splice(0..0, home.iter().copied());
            }
            Some(_) => me.current_out.insert(0, b'~'),
            // Only a literal `~""` is $HOME. `~$unset` is no word and `~"$unset"` is an empty word.
            None if me.has_quoted_empty && !has_expansion => {
                me.current_out.extend_from_slice(home);
            }
            None => {}
        }
        // The first two arms prepend; shift the recorded brace
        // metacharacter offsets so they keep pointing at the same
        // bytes. The `extend_from_slice` arm only runs when
        // `current_out` (and therefore `meta_offsets`) is
        // empty, so the shift is a no-op there.
        let prepended = (me.current_out.len() - len_before) as u32;
        if prepended != 0 {
            for off in &mut me.meta_offsets {
                *off += prepended;
            }
        }
    }

    /// Re-tokenize `current_out` (the
    /// fully-expanded word with `{`/`,`/`}` markers preserved by
    /// `expand_simple_no_io`) and push each variant as a separate argv word.
    fn do_brace_expand(me: &mut Expansion) {
        use bun_shell_parser::braces;
        if me.current_out.is_empty() {
            Self::push_current_out(me);
            me.state = ExpansionState::Done;
            return;
        }
        // Only the `{`/`,`/`}` bytes recorded in `meta_offsets` (written
        // by literal BraceBegin/Comma/BraceEnd atoms) are brace-expansion
        // metacharacters. Bytes from Text/Var/cmd-subst expansion — notably JS
        // `${...}` interpolations — are data: backslash-escape them so the
        // brace lexer cannot be steered into emitting extra argv words.
        // (`meta_offsets` also records literal `*`/`**` positions for the glob
        // path; those are inert here since `*` is not in the escape set.)
        let mut escaped: Vec<u8> = Vec::with_capacity(me.current_out.len());
        let mut next_meta = 0usize;
        for (i, &b) in me.current_out.iter().enumerate() {
            if next_meta < me.meta_offsets.len() && me.meta_offsets[next_meta] as usize == i {
                next_meta += 1;
            } else if matches!(b, b'{' | b'}' | b',' | b'\\') {
                escaped.push(b'\\');
            }
            escaped.push(b);
        }
        let mut lexer_output = braces::tokenize(&escaped);
        let count = braces::calculate_expanded_amount(&lexer_output.tokens[..]);
        // Hard cap before preallocation: `calculate_expanded_amount` saturates
        // to `u32::MAX`, so a tiny nested input can otherwise request a huge `Vec`.
        const MAX_BRACE_EXPANSIONS: u32 = 65536;
        if count > MAX_BRACE_EXPANSIONS {
            let msg = format!("too many brace expansions ({count} > {MAX_BRACE_EXPANSIONS})");
            me.state = ExpansionState::Err(Box::new(ShellErr::Custom(msg.into_bytes().into())));
            return;
        }
        let count = count as usize;
        let expanded: Vec<Vec<u8>> = if count == 0 {
            // No `{...}` group formed an expansion (no top-level comma, or
            // unbalanced); emit the word unchanged. `expand` would index
            // `out[0]` of an empty slice here. Keep `current_out` for glob.
            vec![me.current_out.clone()]
        } else {
            let mut expanded: Vec<Vec<u8>> = (0..count).map(|_| Vec::new()).collect();
            let arena = bun_alloc::Arena::new();
            if let Err(e) = braces::expand(
                &arena,
                &mut lexer_output.tokens[..],
                &mut expanded[..],
                lexer_output.contains_nested,
            ) {
                let msg = match e {
                    braces::ParserError::TooManyBraces => "too many braces in brace expansion",
                    // The word has more than `u16::MAX` brace tokens.
                    braces::ParserError::UnexpectedToken => {
                        "unexpected token while expanding braces"
                    }
                };
                me.state = ExpansionState::Err(Box::new(ShellErr::Custom(msg.as_bytes().into())));
                return;
            }
            drop(arena);
            expanded
        };

        // Push each variant as its own word; word boundaries are recorded
        // via `bounds`.
        for s in expanded {
            Self::push_variant(me, &s);
        }

        if me.node.has_glob_expansion() {
            // brace + glob composes. Keep
            // `current_out` (the original pattern, e.g. `src/*.{ts,tsx}`) so
            // the glob walker brace-expands and globs it; its matches are
            // appended after the literal brace variants already pushed above.
            me.state = ExpansionState::Glob;
        } else {
            me.current_out.clear();
            me.state = ExpansionState::Done;
        }
    }

    /// Build the pattern handed to the glob walker from `current_out`,
    /// neutralizing every glob metacharacter byte that was *not* written by a
    /// literal metacharacter atom (those positions are recorded in
    /// `meta_offsets`). Metacharacters arriving via JS `${...}` interpolation,
    /// `$var`, command substitution, or quoted text are data and must not be
    /// able to broaden the match. Mirrors `do_brace_expand`'s escaping loop,
    /// but the glob matcher has no general backslash-escape that survives
    /// `build_pattern_components` on every platform, so each byte is wrapped
    /// in a single-character class (`[c]`) — or a one-branch brace group for
    /// a component-leading `!` — which the matcher provably treats as that
    /// literal character.
    /// `current_out` itself is not mutated: the no-match error message and the
    /// assignment-position literal fallback keep using the original word.
    fn neutralize_glob_metachars(current_out: &[u8], meta_offsets: &[u32]) -> Vec<u8> {
        let mut pattern: Vec<u8> = Vec::with_capacity(current_out.len());
        let mut next_meta = 0usize;
        for (i, &b) in current_out.iter().enumerate() {
            if next_meta < meta_offsets.len() && meta_offsets[next_meta] as usize == i {
                next_meta += 1;
                pattern.push(b);
                continue;
            }
            match b {
                // `[c]` is a single-character class containing only `c`.
                b'*' | b'?' | b'[' | b']' | b'{' | b'}' | b',' => {
                    pattern.extend_from_slice(&[b'[', b, b']']);
                }
                // The shell has no literal atom for `(` in a word, so here it is always data. It only means something to the
                // matcher after one of these, as the start of an extglob group, and without a group `)` and `|` are plain
                // characters. Any other `(` stays bare, so that `Dropbox (Personal)` is still a literal component, which
                // the walker opens by name: that follows a symlink, and ignores case where the file system does.
                b'(' if matches!(pattern.last(), Some(b'?' | b'*' | b'+' | b'@' | b'!')) => {
                    pattern.extend_from_slice(b"[(]");
                }
                // `[!]`/`[^]` would be a negated class, so `!` cannot use the
                // class wrapper. Only a `!` at the start of a path component
                // (the same split `build_pattern_components` performs) can act
                // as pattern syntax — the matcher's negation loop — so wrap
                // that one in a one-branch brace group whose sole branch is
                // the literal `!`. Every other `!` already matches literally
                // (a `(` after it is wrapped, so it can't start `!(`)
                // and is emitted bare: wrapping each one costs a brace-stack
                // slot per byte, and a run of more than 10 interpolated `!`
                // would overflow the matcher's bounded brace stack and turn
                // the whole word into a spurious no-match.
                b'!' => {
                    let starts_component =
                        pattern.last().is_none_or(|&prev| bun_paths::is_sep(prev));
                    if starts_component {
                        pattern.extend_from_slice(b"{!}");
                    } else {
                        pattern.push(b'!');
                    }
                }
                // `[\\]` is a class containing an escaped `\`; the 3-byte
                // `[\]` would mis-parse as a class containing an escaped `]`.
                #[cfg(not(windows))]
                b'\\' => pattern.extend_from_slice(b"[\\\\]"),
                // On Windows `\` is a native path separator (same pass-through
                // policy as `/`); wrapping it would let the component splitter
                // cut the synthesized brackets apart.
                _ => pattern.push(b),
            }
        }
        pattern
    }

    /// Whether the field in `current_out` is text: it has no `*` of the
    /// script, and the atom has a `${...}`, whose word can end the field that
    /// has the `*`. With no form, the walk of the atom is for this field also
    /// when it has no `*`.
    fn is_text_of_form(me: &Expansion) -> bool {
        let has_glob_syntax = me
            .meta_offsets
            .iter()
            .any(|&offset| me.current_out.get(offset as usize) == Some(&b'*'));
        if has_glob_syntax {
            return false;
        }
        let is_form = |atom: &ast::SimpleAtom| matches!(atom, ast::SimpleAtom::Param(_));
        match me.node {
            ast::Atom::Simple(atom) => is_form(atom),
            ast::Atom::Compound(compound) => compound.atoms.iter().any(is_form),
        }
    }

    /// Kick off an off-thread
    /// glob walk for the assembled pattern in `current_out`.
    fn transition_to_glob_state(interp: &mut Interpreter, this: NodeId) -> Yield {
        use crate::shell::dispatch_tasks::ShellGlobTask;
        let pattern: Vec<u8>;
        let cwd: Vec<u8>;
        {
            let me = interp.nodes[this.idx()].as_expansion_mut();
            if Self::is_text_of_form(me) {
                if matches!(me.state, ExpansionState::Glob) {
                    // `do_brace_expand` added the variants.
                    me.current_out.clear();
                } else {
                    Self::push_current_out(me);
                }
                me.state = ExpansionState::Done;
                return Yield::Next(this);
            }
            me.state = ExpansionState::Glob;
            pattern = Self::neutralize_glob_metachars(&me.current_out, &me.meta_offsets);
            cwd = interp.envs[me.base.shell].cwd().to_vec();
        }
        let walker = match bun_glob::BunGlobWalkerZ::init_with_cwd(
            &pattern, &cwd, false, false, false, false, false, None,
        ) {
            Ok(Ok(w)) => w,
            Ok(Err(e)) => {
                interp.as_expansion_mut(this).state =
                    ExpansionState::Err(Box::new(ShellErr::new_sys(&e)));
                return Yield::Next(this);
            }
            Err(e) => {
                interp.as_expansion_mut(this).state = ExpansionState::Err(Box::new(
                    ShellErr::Custom(e.to_string().into_bytes().into()),
                ));
                return Yield::Next(this);
            }
        };
        ShellGlobTask::create_and_schedule(interp, this, walker);
        Yield::suspended()
    }

    /// Appends the no-IO expansion of
    /// one [`ast::SimpleAtom`] to `out`. Returns `true` for `CmdSubst` and
    /// `Arith`, which the caller runs a child node for, and for `Param` and
    /// `ParamSpace`, which it expands.
    fn expand_simple_no_io(
        shell: &ShellExecEnv,
        atom: &ast::SimpleAtom,
        out: &mut Vec<u8>,
        meta_offsets: &mut Vec<u32>,
        has_quoted_empty: &mut bool,
        expand_tilde: bool,
        var_argv: &mut VarArgv,
    ) -> bool {
        match atom {
            ast::SimpleAtom::Text(txt) => out.extend_from_slice(txt),
            ast::SimpleAtom::QuotedEmpty => {
                // Sets `has_quoted_empty = true` so an empty word is still pushed
                // as an arg. The flag is *required* — without it Cmd cannot
                // tell `""` (one empty arg) from `$unset` (no arg), since
                // both leave `out.buf` empty.
                *has_quoted_empty = true;
            }
            ast::SimpleAtom::Var(label) => {
                // Spec `expandVar`: shell_env first, then export_env, else "".
                if let Some(v) = shell
                    .shell_env
                    .get(label)
                    .or_else(|| shell.export_env.get(label))
                {
                    out.extend_from_slice(v);
                }
            }
            ast::SimpleAtom::VarArgv(int) => {
                var_argv.append::<false>(out, u32::from(*int));
            }
            ast::SimpleAtom::Asterisk => {
                meta_offsets.push(out.len() as u32);
                out.push(b'*');
            }
            ast::SimpleAtom::DoubleAsterisk => {
                // Both bytes must be recorded or `neutralize_glob_metachars`
                // would wrap the second `*`, breaking `**`.
                meta_offsets.push(out.len() as u32);
                meta_offsets.push(out.len() as u32 + 1);
                out.extend_from_slice(b"**");
            }
            ast::SimpleAtom::BraceBegin => {
                meta_offsets.push(out.len() as u32);
                out.push(b'{');
            }
            ast::SimpleAtom::BraceEnd => {
                meta_offsets.push(out.len() as u32);
                out.push(b'}');
            }
            ast::SimpleAtom::Comma => {
                meta_offsets.push(out.len() as u32);
                out.push(b',');
            }
            ast::SimpleAtom::Tilde => {
                if expand_tilde {
                    out.extend_from_slice(shell.get_homedir());
                } else {
                    out.push(b'~');
                }
            }
            ast::SimpleAtom::CmdSubst(_)
            | ast::SimpleAtom::Arith(_)
            | ast::SimpleAtom::Param(_)
            | ast::SimpleAtom::ParamSpace(_) => return true,
        }
        false
    }

    /// Expands the `${...}` at `word_idx`. `None`: it is expanded, or it
    /// failed and `state` is the error. Else the `Expansion` of its word is
    /// started, and `param_expanded` goes on when that one is done.
    #[cold]
    fn expand_param(
        interp: &mut Interpreter<'a>,
        this: NodeId,
        param: &'a ast::ParamExp<'a>,
    ) -> Option<Yield> {
        use ast::{ParamOp, ParamTarget};
        use std::io::Write as _;

        let parent = interp.as_expansion(this).base.parent;
        let is_cond_operand = matches!(interp.node(parent), Node::CondExpr(_));
        let me = interp.nodes[this.idx()].as_expansion_mut();
        let start = me.current_out.len();
        let head = param.head;

        if head.op == ParamOp::Bad {
            let ParamTarget::Name(form) = param.target else {
                unreachable!("the lexer names a bad form by its text")
            };
            Self::stop(interp, this, [form, b": bad substitution"].concat());
            return None;
        }

        let is_set = match param.target {
            ParamTarget::Name(name) => {
                let shell = &interp.envs[me.base.shell];
                let value = shell
                    .shell_env
                    .get(name)
                    .or_else(|| shell.export_env.get(name));
                if let Some(value) = value {
                    me.current_out.extend_from_slice(value);
                }
                value.is_some()
            }
            ParamTarget::Positional(int) => {
                interp.var_argv.append::<true>(&mut me.current_out, int)
            }
        };
        let is_absent = !is_set || (head.colon && me.current_out.len() == start);

        let word = match head.op {
            ParamOp::Value => None,
            ParamOp::Length => {
                let chars = me.current_out[start..]
                    .iter()
                    .filter(|&&byte| byte & 0xC0 != 0x80)
                    .count();
                me.current_out.truncate(start);
                let _ = write!(me.current_out, "{chars}");
                None
            }
            ParamOp::Default | ParamOp::Assign | ParamOp::Error if !is_absent => None,
            ParamOp::Alternate if is_absent => {
                me.current_out.truncate(start);
                None
            }
            // An assignment value and an operand of `[[ ]]` are one string.
            ParamOp::Default | ParamOp::Alternate
                if head.quoted || me.assign_ctx || is_cond_operand =>
            {
                Some(Word::Text)
            }
            ParamOp::Default | ParamOp::Alternate => Some(Word::Fields),
            ParamOp::Assign => {
                if let ParamTarget::Positional(int) = param.target {
                    let message = format!("${int}: cannot assign in this way");
                    Self::stop(interp, this, message.into_bytes());
                    return None;
                }
                Some(Word::Value)
            }
            // Nothing can be taken off a value that is not there, so the pattern is not expanded.
            ParamOp::Trim(_) if me.current_out.len() == start => None,
            ParamOp::Error | ParamOp::Trim(_) => Some(Word::Value),
            ParamOp::Bad => unreachable!(),
        };

        let Some(word) = word else {
            Self::finish_param(me, head, start);
            return None;
        };
        // The value stays for a pattern to take a part of. Any other word is there in its place.
        if !matches!(head.op, ParamOp::Trim(_)) {
            me.current_out.truncate(start);
        }
        me.state = ExpansionState::Param(start as u32);
        let shell = me.base.shell;
        let child = Expansion::init(interp, shell, &param.word, this, word != Word::Fields);
        interp.as_expansion_mut(child).word = Some(word);
        if word != Word::Value {
            Self::move_output(interp, this, child);
        }
        interp.as_expansion_mut(this).child = Some(child);
        Some(Expansion::start(interp, child))
    }

    /// The word of the `${NAME<op>word}` at `word_idx` is expanded.
    fn param_expanded(
        interp: &mut Interpreter,
        this: NodeId,
        child: NodeId,
        exit_code: ExitCode,
    ) -> Yield {
        use ast::{ParamOp, ParamTarget};

        let (param, start) = {
            let me = interp.as_expansion(this);
            let simple = match me.node {
                ast::Atom::Simple(simple) => simple,
                ast::Atom::Compound(compound) => &compound.atoms[me.word_idx as usize],
            };
            let (ast::SimpleAtom::Param(param), ExpansionState::Param(start)) = (simple, &me.state)
            else {
                unreachable!("`expand_param` started the word of a `Param`")
            };
            (*param, *start as usize)
        };

        if exit_code != 0 {
            let err = Self::take_err(interp, child);
            interp.deinit_node(child);
            let me = interp.nodes[this.idx()].as_expansion_mut();
            me.child = None;
            let Some(err) = err else {
                // The script failed or was killed in a `$(...)` of the word.
                me.state = ExpansionState::Done;
                let parent = me.base.parent;
                return interp.child_done(parent, this, 1);
            };
            // The parameter of a `?` is not there, also when its message does not expand.
            if param.head.op == ParamOp::Error {
                interp.envs[me.base.shell].loop_jump = Some(Self::STOP);
            }
            me.state = ExpansionState::Err(Box::new(err));
            return Yield::Next(this);
        }
        if matches!(param.head.op, ParamOp::Default | ParamOp::Alternate) {
            Self::move_output(interp, child, this);
        } else {
            let (word, stars) = {
                let word = interp.as_expansion_mut(child);
                (
                    core::mem::take(&mut word.current_out),
                    core::mem::take(&mut word.meta_offsets),
                )
            };
            let me = interp.nodes[this.idx()].as_expansion_mut();
            match (param.head.op, param.target) {
                (ParamOp::Assign, ParamTarget::Name(name)) => {
                    me.current_out.extend_from_slice(&word);
                    interp.envs[me.base.shell].assign_var(
                        EnvStr::Slice(name),
                        EnvStr::init_ref_counted(word.into_boxed_slice()),
                        AssignCtx::Shell,
                    );
                }
                (ParamOp::Trim(trim), _) => {
                    let value = &me.current_out[start..];
                    let kept = pattern::trim(value, &word, &stars, trim).len();
                    let taken = value.len() - kept;
                    match trim {
                        pattern::Trim::ShortestPrefix | pattern::Trim::LongestPrefix => {
                            me.current_out.drain(start..start + taken);
                        }
                        pattern::Trim::ShortestSuffix | pattern::Trim::LongestSuffix => {
                            me.current_out.truncate(start + kept);
                        }
                    }
                }
                (_, target) => {
                    let mut message = match target {
                        ParamTarget::Name(name) => name.to_vec(),
                        ParamTarget::Positional(int) => int.to_string().into_bytes(),
                    };
                    message.extend_from_slice(b": ");
                    message.extend_from_slice(match (word.is_empty(), param.head.colon) {
                        (false, _) => &word,
                        (true, true) => b"parameter null or not set",
                        (true, false) => b"parameter not set",
                    });
                    interp.deinit_node(child);
                    interp.as_expansion_mut(this).child = None;
                    Self::stop(interp, this, message);
                    return Yield::Next(this);
                }
            }
        }
        interp.deinit_node(child);
        let me = interp.as_expansion_mut(this);
        me.child = None;
        Self::finish_param(me, param.head, start);
        Yield::Next(this)
    }

    /// A `${...}` has added what it expands to, from `start` on. In the
    /// expression of a `$((...))` that is a number, or the error of this word.
    fn finish_param(me: &mut Expansion, head: ast::ParamHead, start: usize) {
        if head.quoted {
            me.has_quoted_empty = true;
        }
        if !me.arith || Self::splice_arith_operand(me, start) {
            me.word_idx += 1;
            me.state = ExpansionState::Walking;
        }
    }

    /// The word of a `-` or a `+` goes on with the argument of its form: what
    /// `from` has written is `to`'s from here on.
    fn move_output(interp: &mut Interpreter, from: NodeId, to: NodeId) {
        let from = interp.as_expansion_mut(from);
        let written = (
            core::mem::take(&mut from.out),
            core::mem::take(&mut from.current_out),
            core::mem::take(&mut from.meta_offsets),
            from.has_quoted_empty,
            from.earlier_fields,
        );
        let to = interp.as_expansion_mut(to);
        (
            to.out,
            to.current_out,
            to.meta_offsets,
            to.has_quoted_empty,
            to.earlier_fields,
        ) = written;
    }

    /// A form that guards what follows it failed. Its command does not run
    /// and prints `message`, and the script of the env ends there, with
    /// status 1: the lists of commands around this word see the jump.
    fn stop(interp: &mut Interpreter, this: NodeId, message: Vec<u8>) {
        let me = interp.nodes[this.idx()].as_expansion_mut();
        interp.envs[me.base.shell].loop_jump = Some(Self::STOP);
        me.state = ExpansionState::Err(Box::new(ShellErr::Custom(message.into())));
    }

    const STOP: LoopJump = LoopJump {
        kind: LoopJumpKind::Stop(1),
        levels: 0,
    };

    /// Ends the field in `current_out` before the end of the walk. With no
    /// bytes and no `""`, it is no argument.
    #[inline]
    fn end_field(me: &mut Expansion, shell: &ShellExecEnv) {
        if me.earlier_fields != EarlierFields::InOut {
            Self::end_first_field(me, shell);
        }
        if me.current_out.is_empty() && !me.has_quoted_empty {
            return;
        }
        Self::push_current_out(me);
        me.has_quoted_empty = false;
        me.earlier_fields = EarlierFields::InOut;
    }

    /// The first field ends: a `~` that the walk left out is for this one.
    #[cold]
    fn end_first_field(me: &mut Expansion, shell: &ShellExecEnv) {
        if me.earlier_fields == EarlierFields::NoneAfterTilde {
            Self::apply_leading_tilde(me, shell.get_homedir(), true);
        }
        me.earlier_fields = EarlierFields::Empty;
    }

    /// Flush `current_out` into `out`
    /// as the next argv word. The word boundary is recorded as the *previous*
    /// end-offset so the consumer's `[prev..bound]` slicing reconstructs each
    /// word and the trailing `[prev..]` slice yields the final one.
    fn push_current_out(me: &mut Expansion) {
        if me.earlier_fields == EarlierFields::InOut {
            if me.current_out.is_empty() && !me.has_quoted_empty {
                // With no bytes and no `""` it is no argument. `take_out` reports the `""` of a
                // field that is alone in `out` and has no bytes.
                me.has_quoted_empty = me.out.buf.is_empty() && me.out.bounds.is_empty();
                return;
            }
            me.out.bounds.push(me.out.buf.len() as u32);
        }
        me.out.buf.append(&mut me.current_out);
        me.meta_offsets.clear();
    }

    /// Adds a result of brace expansion or of a glob to `out`.
    fn push_variant(me: &mut Expansion, variant: &[u8]) {
        if me.earlier_fields == EarlierFields::InOut {
            me.out.bounds.push(me.out.buf.len() as u32);
        }
        me.out.buf.extend_from_slice(variant);
        if !me.out.buf.is_empty() {
            me.earlier_fields = EarlierFields::InOut;
        }
    }

    /// Newlines→spaces, trim, then split on whitespace runs into separate
    /// argv words.
    fn post_subshell_expansion(me: &mut Expansion, shell: &ShellExecEnv, mut stdout: Vec<u8>) {
        // Strip a single trailing newline, then convert remaining newlines
        // to spaces.
        if stdout.last() == Some(&b'\n') {
            stdout.pop();
        }
        for b in stdout.iter_mut() {
            if *b == b'\n' {
                *b = b' ';
            }
        }
        // Trim leading/trailing whitespace.
        let s: &[u8] = {
            let mut lo = 0usize;
            let mut hi = stdout.len();
            while lo < hi && matches!(stdout[lo], b' ' | b'\n' | b'\r' | b'\t') {
                lo += 1;
            }
            while hi > lo && matches!(stdout[hi - 1], b' ' | b'\n' | b'\r' | b'\t') {
                hi -= 1;
            }
            &stdout[lo..hi]
        };
        if s.is_empty() {
            return;
        }
        // Split on runs of spaces — each run is a word boundary.
        let mut prev_ws = false;
        let mut a = 0usize;
        for (i, &c) in s.iter().enumerate() {
            if prev_ws {
                if c != b' ' {
                    a = i;
                    prev_ws = false;
                }
                continue;
            }
            if c == b' ' {
                prev_ws = true;
                me.current_out.extend_from_slice(&s[a..i]);
                Self::end_field(me, shell);
            }
        }
        me.current_out.extend_from_slice(&s[a..]);
    }

    pub(crate) fn child_done(
        interp: &mut Interpreter,
        this: NodeId,
        child: NodeId,
        exit_code: ExitCode,
    ) -> Yield {
        if matches!(interp.node(child).kind(), StateKind::Expansion) {
            return match interp.as_expansion(this).state {
                ExpansionState::Param(_) => Self::param_expanded(interp, this, child, exit_code),
                _ => Self::arith_expanded(interp, this, child, exit_code),
            };
        }
        // Child is a Script (command substitution). Its captured stdout lives
        // in the duped `ShellExecEnv` it ran in.
        debug_assert!(matches!(interp.node(child).kind(), StateKind::Script));
        // As in sh, where a job holds the pipe open: the output is complete when
        // the jobs launched in here are done. `jobs_done` comes back with the status.
        if interp.envs[interp.as_script(child).base.shell].capture_holds > 0 {
            interp.as_expansion_mut(this).state = ExpansionState::CmdSubstJobs(exit_code);
            return Yield::suspended();
        }
        if interp.stopping() {
            // The script failed or was killed: the rest of the word is not expanded.
            {
                let me = interp.as_expansion_mut(this);
                me.state = ExpansionState::Done;
                me.child = None;
            }
            interp.deinit_node(child);
            let parent = interp.as_expansion(this).base.parent;
            return interp.child_done(parent, this, 1);
        }
        let shell = interp.as_script(child).base.shell;
        let mut stdout = core::mem::take(&mut interp.envs[shell].buffered_stdout);
        // Like bash and dash, drop NUL bytes before trimming and field splitting.
        let had_nul = bun_core::strings::contains_char(&stdout, 0);
        if had_nul {
            stdout.retain(|&b| b != 0);
        }

        // Propagate the exit code if the *whole* atom was a single `$(...)`
        // (so `$(false)` as argv0 fails the command).
        let sole_cmd_subst = matches!(
            interp.as_expansion(this).node,
            ast::Atom::Simple(ast::SimpleAtom::CmdSubst(_))
        );

        let no_split = {
            let me = interp.as_expansion(this);
            me.cmd_subst_quoted || me.assign_ctx
        };
        {
            let me = interp.nodes[this.idx()].as_expansion_mut();
            if exit_code != 0 && sole_cmd_subst {
                me.out_exit_code = exit_code;
            }
            if no_split {
                let mut hi = stdout.len();
                while hi > 0 && matches!(stdout[hi - 1], b' ' | b'\n' | b'\r' | b'\t') {
                    hi -= 1;
                }
                let start = me.current_out.len();
                me.current_out.extend_from_slice(&stdout[..hi]);
                // A quoted substitution is one word, also when it printed nothing.
                if me.cmd_subst_quoted {
                    me.has_quoted_empty = true;
                }
                if me.arith {
                    Self::splice_arith_operand(me, start);
                }
            } else {
                Self::post_subshell_expansion(me, &interp.envs[me.base.shell], stdout);
            }
            me.child = None;
            if !matches!(me.state, ExpansionState::Err(_)) {
                me.word_idx += 1;
                me.state = ExpansionState::Walking;
            }
        }
        interp.deinit_node(child);
        interp.envs.remove(this);
        Yield::Next(this)
    }

    /// In the expression of a `$((...))`, what an expansion added to
    /// `current_out` from `start` on is data. It stays if it is a number, in
    /// parentheses if it has a sign. Anything else is the error of this word,
    /// and `false`.
    fn splice_arith_operand(me: &mut Expansion, start: usize) -> bool {
        let continues = start > 0 && arith::is_number_char(me.current_out[start - 1]);
        let operand: Vec<u8> = match arith::operand(&me.current_out[start..], continues) {
            Ok(arith::Operand::Empty) => Vec::new(),
            Ok(arith::Operand::Text(text)) => text.to_vec(),
            Ok(arith::Operand::Signed(text)) => [b"(", text, b")"].concat(),
            Err(err) => {
                me.state = ExpansionState::Err(Box::new(ShellErr::Custom(err.message().into())));
                return false;
            }
        };
        me.current_out.truncate(start);
        me.current_out.extend_from_slice(&operand);
        true
    }

    /// The expression of a `$((...))` is expanded: its value is what the
    /// `$((...))` adds to the word.
    fn arith_expanded(
        interp: &mut Interpreter,
        this: NodeId,
        child: NodeId,
        exit_code: ExitCode,
    ) -> Yield {
        if exit_code != 0 {
            let err = Self::take_err(interp, child);
            interp.deinit_node(child);
            let me = interp.as_expansion_mut(this);
            me.child = None;
            let Some(err) = err else {
                // The script failed or was killed in a `$(...)` of the expression.
                me.state = ExpansionState::Done;
                let parent = me.base.parent;
                return interp.child_done(parent, this, 1);
            };
            me.state = ExpansionState::Err(Box::new(err));
            return Yield::Next(this);
        }

        let expression = Self::take_out(interp, child).buf;
        interp.deinit_node(child);
        let me = interp.nodes[this.idx()].as_expansion_mut();
        me.child = None;
        let value = arith::evaluate(
            &expression,
            &mut ShellVariables(&mut interp.envs[me.base.shell]),
        );
        match value {
            Ok(value) => {
                use std::io::Write as _;
                let start = me.current_out.len();
                let _ = write!(me.current_out, "{value}");
                if !me.arith || Self::splice_arith_operand(me, start) {
                    me.word_idx += 1;
                    me.state = ExpansionState::Walking;
                }
            }
            Err(err) => {
                me.state = ExpansionState::Err(Box::new(ShellErr::Custom(err.message().into())));
            }
        }
        Yield::Next(this)
    }

    /// Whether this is a `$( )` whose script is done and that waits for the jobs launched in it.
    pub(crate) fn waits_for_jobs(interp: &Interpreter, this: NodeId) -> bool {
        matches!(
            interp.node(this),
            Node::Expansion(me) if matches!(me.state, ExpansionState::CmdSubstJobs(_))
        )
    }

    /// The last job launched in the `$( )` is done (`Interpreter::job_done`).
    pub(crate) fn jobs_done(interp: &mut Interpreter, this: NodeId) -> Yield {
        let me = interp.as_expansion_mut(this);
        let ExpansionState::CmdSubstJobs(exit_code) = me.state else {
            return Yield::suspended();
        };
        me.state = ExpansionState::CmdSubst;
        let script = me
            .child
            .expect("a `$( )` that waits for jobs has its script");
        Self::child_done(interp, this, script, exit_code)
    }

    /// Main-thread re-entry for the
    /// off-thread glob walker — splice each match as a separate word into
    /// `out` then resume the atom-walk trampoline.
    pub(crate) fn on_glob_walk_done(
        interp: &mut Interpreter,
        this: NodeId,
        result: Vec<Vec<u8>>,
        err: Option<crate::shell::dispatch_tasks::ShellGlobErr>,
    ) -> Yield {
        use crate::shell::dispatch_tasks::ShellGlobErr;
        log!("Expansion {} onGlobWalkDone", this);
        let walk_err = match err {
            Some(ShellGlobErr::Syscall(e))
                if matches!(e.get_errno(), bun_sys::E::ENOENT | bun_sys::E::ENOTDIR) =>
            {
                log!("Expansion {} glob walk failed: {}", this, e);
                None
            }
            other => other,
        };

        if result.is_empty() || walk_err.is_some() {
            // In variable assignments a no-match glob
            // expands to the literal pattern; otherwise it's an error.
            let parent = interp.as_expansion(this).base.parent;
            let in_assign = matches!(interp.node(parent).kind(), StateKind::Assign)
                || matches!(
                    interp.node(parent),
                    Node::Cmd(c) if matches!(
                        c.state,
                        crate::shell::states::cmd::CmdState::ExpandingAssigns
                    )
                );
            let me = interp.as_expansion_mut(this);
            if in_assign {
                Self::push_current_out(me);
                me.state = ExpansionState::Done;
            } else if let Some(err) = walk_err {
                let shell_err = match err {
                    ShellGlobErr::Syscall(e) => ShellErr::new_sys(&e),
                    ShellGlobErr::Unknown(e) => ShellErr::Custom(e.to_string().into_bytes().into()),
                };
                me.state = ExpansionState::Err(Box::new(shell_err));
            } else {
                let msg = format!("no matches found: {}", bstr::BStr::new(&me.current_out));
                me.state = ExpansionState::Err(Box::new(ShellErr::Custom(msg.into_bytes().into())));
            }
            return Yield::Next(this);
        }

        {
            let me = interp.as_expansion_mut(this);
            // Push each match as its own argv word. The
            // walker arena owns the strings, so they were `to_vec`'d already.
            for entry in result {
                Self::push_variant(me, &entry);
            }
            me.state = ExpansionState::Done;
        }
        Yield::Next(this)
    }

    /// Take the error out of `state == Err(_)` (called by the parent on
    /// `child_done(_, 1)` to print it). Leaves `state == Done`.
    pub(crate) fn take_err(interp: &mut Interpreter, this: NodeId) -> Option<ShellErr> {
        let me = interp.as_expansion_mut(this);
        match core::mem::replace(&mut me.state, ExpansionState::Done) {
            ExpansionState::Err(e) => Some(*e),
            other => {
                me.state = other;
                None
            }
        }
    }

    pub(crate) fn deinit(interp: &mut Interpreter, this: NodeId) {
        log!("Expansion {} deinit", this);
        let child = interp.as_expansion_mut(this).child.take();
        if let Some(c) = child {
            interp.deinit_node(c);
        }
    }

    /// Take the expanded output (called by the parent after `child_done`).
    pub(crate) fn take_out(interp: &mut Interpreter, this: NodeId) -> ExpansionOut {
        let me = interp.as_expansion_mut(this);
        let mut out = core::mem::take(&mut me.out);
        out.out_exit_code = me.out_exit_code;
        out.has_quoted_empty = me.has_quoted_empty;
        out
    }
}

/// The variables of a shell, as the expression of a `$((...))` reads and
/// assigns them: where `$name` looks, and where `name=value` puts them.
struct ShellVariables<'e, 'a>(&'e mut ShellExecEnv<'a>);

impl arith::Variables for ShellVariables<'_, '_> {
    fn get(&self, name: &[u8]) -> Option<Vec<u8>> {
        self.0
            .shell_env
            .get(name)
            .or_else(|| self.0.export_env.get(name))
            .map(<[u8]>::to_vec)
    }

    fn set(&mut self, name: &[u8], value: i64) {
        let label = EnvStr::init_ref_counted(name.into());
        let value = EnvStr::init_ref_counted(value.to_string().into_bytes().into_boxed_slice());
        self.0.assign_var(label, value, AssignCtx::Shell);
    }
}
