use core::cmp::Ordering;
use core::fmt;
use std::borrow::Cow;

use bstr::BStr;
use bun_alloc::AllocError;
use bun_core::ZBox;
use bun_core::strings;
use bun_semver::string::Buf as StringBuf;
use bun_semver::{SlicedString, Version, query};
use bun_sha_hmac::sha as Crypto;
use bun_url::PercentEncoding;

use crate::dependency::{self as Dependency, TagExt as _};
use crate::hosted_git_info;
use crate::resolution::fmt_store_url;

// MOVE_DOWN: data struct + Default + buffer-relative `order`/`clone`/
// `eql` now live in `bun_install_types::resolver_hooks` so the resolver and
// `Resolution.Value`/`Dependency.Version.Value` can name a real type. The
// install-tier behaviour below (parsing, formatting, git CLI, download/
// checkout) is provided as an extension trait so existing
// `repo.method(...)` / `Repository::method(...)` call sites keep resolving
// once `RepositoryExt` is in scope.
pub use bun_install_types::resolver_hooks::Repository;

/// The environment of every `git` process that `bun install` spawns.
pub(crate) struct GitEnv {
    /// `KEY=VALUE\0` array for spawn.
    pub(crate) envp: bun_core::CStringList,
    /// `git` resolved on the env's `PATH`. `None` when git is not installed.
    pub(crate) git: Option<ZBox>,
    /// False for the provisional environment that only `CONFIG_QUERY` itself runs in.
    pub(crate) is_settled: bool,
}

impl GitEnv {
    /// Prints `core.askpass` and `core.sshcommand`, each only if a file, include, or variable that
    /// git reads sets it. `--git-dir` excludes the project's own config, which no clone reads.
    pub(crate) const CONFIG_QUERY: &'static [&'static [u8]] = &[
        concat!("--git-dir=", bun_core::null_device!()).as_bytes(),
        b"config",
        b"--name-only",
        b"--get-regexp",
        br"^core\.(askpass|sshcommand)$",
    ];

    /// `configured` is the output of `CONFIG_QUERY`, or `None` for the environment that runs it.
    pub(crate) fn new(configured: Option<&[u8]>) -> GitEnv {
        let mut map = bun_core::handle_oom(bun_dotenv::Map::for_git_child());
        // `bunx` sets these for its own install only. Git runs the user's hooks, which must not
        // inherit them.
        map.remove(b"BUN_INTERNAL_BUNX_INSTALL");
        map.remove(b"BUN_INTERNAL_BUNX_HAS_COPY");
        // Git ignores `refs/replace`, so a commit hash always gives the content that it names.
        bun_core::handle_oom(map.put(b"GIT_NO_REPLACE_OBJECTS", b"1"));
        // The checkout of a directory runs with `--literal-pathspecs`, and git stops when the
        // environment sets another pathspec mode. A hook of `git --icase-pathspecs` has one.
        for pathspec_mode in [
            b"GIT_LITERAL_PATHSPECS".as_slice(),
            b"GIT_GLOB_PATHSPECS",
            b"GIT_NOGLOB_PATHSPECS",
            b"GIT_ICASE_PATHSPECS",
        ] {
            map.remove(pathspec_mode);
        }

        if let Some(configured) = configured {
            // Prompts are off by default, because the install's own output would hide them.
            if map.get(b"GIT_ASKPASS").is_none() && !strings::contains(configured, b"core.askpass")
            {
                bun_core::handle_oom(map.put(b"GIT_ASKPASS", b"echo"));
            }

            // `GIT_SSH_COMMAND` overrides `core.sshCommand` and `GIT_SSH`, so it is only set when
            // the user has set neither.
            if map.get(b"GIT_SSH_COMMAND").is_none()
                && map.get(b"GIT_SSH").is_none()
                && !strings::contains(configured, b"core.sshcommand")
            {
                bun_core::handle_oom(map.put(
                    b"GIT_SSH_COMMAND",
                    b"ssh -oStrictHostKeyChecking=accept-new",
                ));
            }
        }

        // The spawn does no `PATH` search; resolve `git` on the child's `PATH`.
        let git =
            bun_which::which(map.get(b"PATH").unwrap_or(b""), b"", b"git").map(|git| git.to_zbox());

        GitEnv {
            envp: map.to_envp(),
            git,
            is_settled: configured.is_some(),
        }
    }
}

/// Returns the domain of a shorthand host, e.g. `gitlab.com` for the `gitlab` in
/// `gitlab:user/repo`.
fn shorthand_domain(host: &[u8]) -> Option<&'static [u8]> {
    hosted_git_info::HostProvider::from_shortcut(host, false).map(|provider| provider.domain())
}

/// Returns the `repo` to record in the lockfile for `host:path`. That's `ssh://host:path`, which is
/// what reading `git+ssh://host:path` from bun.lock gives back. A shorthand (`gitlab:user/repo`)
/// becomes a URL.
pub(crate) fn locked_scp_like(repo: &[u8]) -> Option<Vec<u8>> {
    if !Dependency::is_scp_like_path(repo) {
        return None;
    }
    let host = &repo[..strings::index_of_char_usize(repo, b':').unwrap_or(0)];
    Some(match shorthand_domain(host) {
        Some(_) => scp_like_to_url(b"ssh://git@", repo),
        None => [b"ssh://".as_slice(), repo].concat(),
    })
}

/// The tag becomes part of a cache folder name that must fit in a path buffer.
pub(crate) const MAX_RESOLVED_TAG_LEN: usize = 256;

/// `resolved` is the `.bun-tag` value persisted to the lockfile (a commit SHA for
/// `git`, or `<owner>-<repo>-<sha>` for `github`). It is concatenated into a cache
/// directory name and passed to `git checkout`, so it must be a single safe path
/// component: no separators, no NUL, and no leading `-` that git would parse as an
/// option.
pub(crate) fn is_safe_resolved_tag(resolved: &[u8]) -> bool {
    !resolved.is_empty()
        && resolved.len() <= MAX_RESOLVED_TAG_LEN
        && resolved[0] != b'-'
        && resolved != b"."
        && resolved != b".."
        && resolved
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// The name of the root folder in GitHub's tarball of `commit`. A fresh install records that name
/// as `resolved`.
pub(crate) fn github_tarball_tag(owner: &[u8], repo: &[u8], commit: &[u8]) -> Option<Vec<u8>> {
    let tag = [owner, b"-", repo, b"-", &commit[..commit.len().min(7)]].concat();
    is_safe_resolved_tag(&tag).then_some(tag)
}

/// What one package of a repository is known by: in the name of its cache folder, in its
/// `.bun-tag`, in its checkout task and in the third element of its bun.lock row. It is
/// `resolved` for the repository root and `<resolved>_p<key of the path>` for a directory, so
/// two directories of one commit are two packages, and a bun that does not read `path:` finds no
/// commit and no cache folder by that name.
///
/// The key is the first 16 bytes of the SHA-256 of the path, as 32 hex digits. The projects of a
/// machine share one cache, and the name of a cache folder has nothing else of the path, so the
/// author of a repository must not be able to make two paths with one key.
pub struct InstallTag<'a>(Cow<'a, [u8]>);

const PATH_KEY_PREFIX: &[u8] = b"_p";
const PATH_KEY_DIGITS: usize = 32;
const PATH_KEY_LEN: usize = PATH_KEY_PREFIX.len() + PATH_KEY_DIGITS;

impl<'a> InstallTag<'a> {
    /// The remedy for a lockfile in which a package without a path has the tag of a directory.
    pub(crate) const SAVED_WITHOUT_PATH_NOTE: &'static str = "a bun that does not read \"path:\" saved this lockfile: restore it, or run \"bun install\" to resolve the dependencies again";

    /// `resolved` is a commit, `<owner>-<repo>-<commit>`, or a committish that is not resolved
    /// yet. `path` is one that `GitFragment` accepts.
    pub(crate) fn new(resolved: &'a [u8], path: &[u8]) -> Self {
        if path.is_empty() {
            return Self(Cow::Borrowed(resolved));
        }
        Self(Cow::Owned(
            [resolved, Self::path_key(path).as_slice()].concat(),
        ))
    }

    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    /// Whether `tag` is the tag of `resolved` and `path`.
    pub(crate) fn matches(tag: &[u8], resolved: &[u8], path: &[u8]) -> bool {
        if path.is_empty() {
            return tag == resolved;
        }
        tag.len() == resolved.len() + PATH_KEY_LEN
            && tag.starts_with(resolved)
            && tag[resolved.len()..] == Self::path_key(path)
    }

    /// What the tag of a package in `path` ends with.
    pub(crate) fn path_key(path: &[u8]) -> [u8; PATH_KEY_LEN] {
        let mut digest = [0u8; Crypto::SHA256::DIGEST];
        Crypto::SHA256::hash(path, &mut digest);
        let mut key = [0u8; PATH_KEY_LEN];
        let (prefix, digits) = key.split_at_mut(PATH_KEY_PREFIX.len());
        prefix.copy_from_slice(PATH_KEY_PREFIX);
        bun_core::fmt::bytes_to_hex_lower(&digest[..PATH_KEY_DIGITS / 2], digits);
        key
    }

    /// `resolved` of a tag that ends with the key of a path, and `None` for the tag of a
    /// repository root. Only the shape of the key is read: a lockfile has the path next to the
    /// tag, so what it holds does not depend on how a bun makes the key.
    pub(crate) fn before_path_key(tag: &[u8]) -> Option<&[u8]> {
        let (resolved, key) = tag.split_at(tag.len().checked_sub(PATH_KEY_LEN)?);
        let digits = key.strip_prefix(PATH_KEY_PREFIX)?;
        digits.iter().all(u8::is_ascii_hexdigit).then_some(resolved)
    }
}

/// `#semver:<range>`: npm, pnpm and yarn resolve such a git dependency to the highest
/// version tag of the repository that satisfies the range.
pub(crate) fn is_semver_committish(committish: &[u8]) -> bool {
    committish.starts_with(b"semver:")
}

/// All 40 digits of a commit. A branch or a tag can move between two requests for it, and this
/// cannot.
pub(crate) fn is_full_commit(committish: &[u8]) -> bool {
    committish.len() == 40 && committish.iter().all(u8::is_ascii_hexdigit)
}

/// The commit in `resolved`, which is `<owner>-<repo>-<commit>` for a GitHub package.
pub(crate) fn commit_of_resolved(resolved: &[u8]) -> &[u8] {
    match strings::last_index_of_char(resolved, b'-') {
        Some(i) => &resolved[i + 1..],
        None => resolved,
    }
}

/// The range of a `semver:` committish. Percent-decoded: `semver:%5E1.2.3` is how a
/// URL spells `^1.2.3`.
pub(crate) fn semver_range(committish: &[u8]) -> Option<Box<[u8]>> {
    let range = committish.strip_prefix(b"semver:")?;
    Some(PercentEncoding::decode_alloc(range).unwrap_or_else(|_| Box::from(range)))
}

/// The version a tag names, read the way pnpm and pacote read one: `1.2.3` or `v1.2.3`,
/// optionally with a prerelease or build suffix. `latest`, `v1.2` and `pkg@1.2.3` name none.
/// `Version::parse` stops quietly at a byte it does not know and reads a number it cannot
/// hold as 0, so the whole tag is checked here first.
fn version_of_tag(tag: &[u8]) -> Option<&[u8]> {
    // node-semver's MAX_SAFE_COMPONENT_LENGTH
    const MAX_DIGITS: usize = 16;

    let version = tag.strip_prefix(b"v").unwrap_or(tag);
    let mut rest = version;
    for component in 0..3 {
        let digits = rest.iter().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 || digits > MAX_DIGITS {
            return None;
        }
        rest = &rest[digits..];
        if component < 2 {
            rest = rest.strip_prefix(b".")?;
        }
    }
    let valid_suffix = match rest {
        [] => true,
        [b'-' | b'+', identifiers @ ..] => {
            !identifiers.is_empty()
                && identifiers
                    .iter()
                    .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'+' | b'.'))
        }
        _ => false,
    };
    valid_suffix.then_some(version)
}

/// Whether `range` is something `query::parse` should see. It takes any text (`nightly`
/// parses to no comparator at all, `vnext` to one that every version satisfies), so what
/// is not a range by the rule that tells `"pkg": "^1.2.3"` from `"pkg": "nightly"` is
/// turned away first, and so is one with a `:`, which no range has. An empty range stands for
/// every release.
fn is_version_range(range: &[u8]) -> bool {
    range.is_empty()
        || (Dependency::Tag::infer(range) == Dependency::Tag::Npm
            && !strings::contains_char(range, b':'))
}

/// The commit of the highest version tag that satisfies `range`, out of `git ls-remote
/// --tags` output: one `<sha>\trefs/tags/<tag>` line per tag, an annotated tag followed
/// by a `<tag>^{}` line with the commit it points to. Nothing satisfies a range that is
/// not one.
pub(crate) fn max_satisfying_tag<'a>(ls_remote: &'a [u8], range: &[u8]) -> Option<&'a [u8]> {
    let range = strings::trim(range, b" \t");
    if !is_version_range(range) {
        return None;
    }
    let group = bun_core::handle_oom(query::parse(range, SlicedString::init(range, range)));
    if group.is_empty() && !range.is_empty() {
        return None;
    }
    let exact = group.get_exact_version();

    struct Best<'a> {
        version: Version,
        literal: &'a [u8],
        tag: &'a [u8],
        commit: &'a [u8],
    }
    let mut best: Option<Best<'a>> = None;
    for line in strings::split(ls_remote, b"\n") {
        let Some((commit, name)) = strings::split_once_char(strings::trim(line, b"\r"), b'\t')
        else {
            continue;
        };
        let Some(tag) = name.strip_prefix(b"refs/tags/") else {
            continue;
        };
        if commit.is_empty() || !commit.iter().all(u8::is_ascii_hexdigit) {
            continue;
        }
        if let Some(annotated) = tag.strip_suffix(b"^{}") {
            if let Some(best) = &mut best {
                if best.tag == annotated {
                    best.commit = commit;
                }
            }
            continue;
        }
        let Some(literal) = version_of_tag(tag) else {
            continue;
        };
        let parsed = Version::parse(SlicedString::init(literal, literal));
        if !parsed.valid {
            continue;
        }
        let version = parsed.version.min();
        let satisfies = match exact {
            Some(exact) => version.eql(exact),
            None => group.satisfies(version, range, literal),
        };
        if satisfies
            && best.as_ref().is_none_or(|best| {
                version.order(best.version, literal, best.literal) == Ordering::Greater
            })
        {
            best = Some(Best {
                version,
                literal,
                tag,
                commit,
            });
        }
    }

    best.map(|best| best.commit)
}

/// What follows the `#` of a git or GitHub dependency: a committish, the directory of the package
/// in the repository, or both. pnpm joins the two with `&` (`#main&path:packages/a`), npm with
/// `::`. Each part is a slice of the text that was parsed.
#[derive(Clone, Copy)]
pub(crate) struct GitFragment<'a> {
    /// As written: a ref, a commit or `semver:<range>`.
    pub(crate) committish: &'a [u8],
    /// Components joined by `/`, with none in front or behind. Empty for the repository root.
    pub(crate) path: &'a [u8],
}

/// The part of a fragment that a rule refuses, and the rule.
pub(crate) struct GitFragmentError<'a> {
    rejected: &'a [u8],
    rule: &'static str,
}

impl GitFragmentError<'_> {
    pub(crate) fn rule(&self) -> &'static str {
        self.rule
    }
}

impl fmt::Display for GitFragmentError<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} in \"{}\"",
            self.rule,
            bun_core::fmt::escape_control_chars(self.rejected)
        )
    }
}

impl<'a> GitFragment<'a> {
    const PATH_KEY: &'static [u8] = b"path:";
    /// A path is a part of the name of a file in the cache, and of a row of bun.lock.
    pub(crate) const MAX_PATH_LEN: usize = 1024;

    /// A fragment without a `path:` parameter is the committish, as it is written.
    pub(crate) fn parse(fragment: &'a [u8]) -> Result<Self, GitFragmentError<'a>> {
        let Some((before, value, after)) = Self::path_parameter(fragment) else {
            return Ok(Self {
                committish: fragment,
                path: b"",
            });
        };
        let refuse = |rule| {
            Err(GitFragmentError {
                rejected: fragment,
                rule,
            })
        };
        if Self::path_parameter(after).is_some() {
            return refuse("\"path:\" is given more than once");
        }
        if !before.is_empty() && !after.is_empty() {
            return refuse("a branch, tag, commit or range is given on both sides of \"path:\"");
        }
        Ok(Self {
            committish: if before.is_empty() { after } else { before },
            path: Self::checked_path(value)?,
        })
    }

    /// Whether the fragment has a `path:` parameter, with a value that is accepted or not.
    pub(crate) fn has_path(fragment: &'a [u8]) -> bool {
        Self::path_parameter(fragment).is_some()
    }

    /// Returns the text before the first `path:` parameter, its value, and the text after it.
    /// `path:` is a parameter at the start of the fragment and after `&` or `::`. A `&` without
    /// it is a byte of a ref.
    fn path_parameter(fragment: &'a [u8]) -> Option<(&'a [u8], &'a [u8], &'a [u8])> {
        let mut searched = 0;
        loop {
            let at = searched + strings::index_of(&fragment[searched..], Self::PATH_KEY)?;
            let before = match &fragment[..at] {
                [] => Some(&fragment[..0]),
                before => (before.strip_suffix(b"::")).or_else(|| before.strip_suffix(b"&")),
            };
            let rest = &fragment[at + Self::PATH_KEY.len()..];
            if let Some(before) = before {
                let separator = match (
                    strings::index_of_char_usize(rest, b'&'),
                    strings::index_of(rest, b"::"),
                ) {
                    (Some(amp), Some(colons)) if colons < amp => Some((colons, 2)),
                    (Some(amp), _) => Some((amp, 1)),
                    (None, Some(colons)) => Some((colons, 2)),
                    (None, None) => None,
                };
                return Some(match separator {
                    Some((end, len)) => (before, &rest[..end], &rest[end + len..]),
                    None => (before, rest, &rest[rest.len()..]),
                });
            }
            searched = at + Self::PATH_KEY.len();
        }
    }

    /// The value of `path:` as a path that stays in the repository, and that a bun.lock row
    /// gives back as it is. pnpm writes it with a `/` in front. A lockfile and a migration check
    /// the path they read with this too.
    pub(crate) fn checked_path(value: &'a [u8]) -> Result<&'a [u8], GitFragmentError<'a>> {
        let refuse = |rule| {
            Err(GitFragmentError {
                rejected: value,
                rule,
            })
        };
        let path = strings::trim(value, b"/");
        if path.is_empty() {
            return Ok(path);
        }
        if path.len() > Self::MAX_PATH_LEN {
            return refuse("the path is longer than 1024 bytes");
        }
        if let Some(at) = strings::index_of_any(path, b"\\:%#&") {
            return refuse(match path[at] {
                b'\\' => "the path has a backslash",
                b':' => "the path has a \":\"",
                // pnpm decodes it, and one directory must not have two spellings.
                b'%' => "the path has a \"%\"",
                // It ends the value of `path:`.
                b'&' => "the path has a \"&\"",
                _ => "the path has a \"#\"",
            });
        }
        if !strings::is_valid_utf8(path) {
            return refuse("the path is not valid UTF-8");
        }
        if Dependency::contains_control_character(path) {
            return refuse("the path has a control character");
        }
        for component in strings::split(path, b"/") {
            match component {
                b"" => return refuse("the path has an empty component"),
                b"." => return refuse("the path has a \".\" component"),
                b".." => return refuse("the path has a \"..\" component"),
                _ => {}
            }
        }
        Ok(path)
    }
}

/// Why a repository of a lockfile is not read.
#[derive(Debug)]
pub enum ParseRepositoryError {
    OutOfMemory,
    /// The rule of `GitFragment` that its fragment breaks.
    Fragment(&'static str),
}

impl From<AllocError> for ParseRepositoryError {
    fn from(_: AllocError) -> Self {
        ParseRepositoryError::OutOfMemory
    }
}

impl From<GitFragmentError<'_>> for ParseRepositoryError {
    fn from(err: GitFragmentError<'_>) -> Self {
        ParseRepositoryError::Fragment(err.rule)
    }
}

/// Install-tier `Repository` behaviour: parsing, formatting, clone URL forms.
pub trait RepositoryExt: Sized {
    fn parse_append_git(
        input: &[u8],
        buf: &mut StringBuf<'_>,
    ) -> Result<Repository, ParseRepositoryError>;
    fn parse_append_github(
        input: &[u8],
        buf: &mut StringBuf<'_>,
    ) -> Result<Repository, ParseRepositoryError>;
    /// For a checkout whose package.json has no `name` (or no package.json at all).
    fn fallback_package_name<'a>(&'a self, string_buf: &'a [u8]) -> &'a [u8];
    fn install_tag<'a>(&'a self, buf: &'a [u8]) -> InstallTag<'a>;
    fn format_as(&self, label: &str, buf: &[u8], writer: &mut impl fmt::Write) -> fmt::Result;
    fn fmt_store_path<'a>(&'a self, label: &'a str, string_buf: &'a [u8])
    -> StorePathFormatter<'a>;
    fn fmt<'a>(&'a self, label: &'a str, buf: &'a [u8]) -> Formatter<'a>;
    /// The commit in `resolved` (`<owner>-<repo>-<commit>` for GitHub).
    fn resolved_commit<'a>(&'a self, buf: &'a [u8]) -> &'a [u8];
    /// The ssh form of a git URL; `None` for an explicit `http(s)://` URL.
    fn try_ssh(url: &[u8]) -> Option<Vec<u8>>;
    /// The https form of a git URL, or `None` when it has none.
    fn try_https(url: &[u8]) -> Option<Vec<u8>>;
}

impl RepositoryExt for Repository {
    fn parse_append_git(
        input: &[u8],
        buf: &mut StringBuf<'_>,
    ) -> Result<Repository, ParseRepositoryError> {
        let mut remain = input;
        if remain.starts_with(b"git+") {
            remain = &remain[b"git+".len()..];
        }
        if let Some(hash) = strings::last_index_of_char(remain, b'#') {
            let fragment = GitFragment::parse(&remain[hash + 1..])?;
            let mut result = Repository {
                repo: buf.append(&remain[..hash])?,
                committish: buf.append(fragment.committish)?,
                ..Default::default()
            };
            if !fragment.path.is_empty() {
                result.path = buf.append(fragment.path)?;
            }
            return Ok(result);
        }
        Ok(Repository {
            repo: buf.append(remain)?,
            ..Default::default()
        })
    }

    fn parse_append_github(
        input: &[u8],
        buf: &mut StringBuf<'_>,
    ) -> Result<Repository, ParseRepositoryError> {
        let mut remain = input;
        if remain.starts_with(b"github:") {
            remain = &remain[b"github:".len()..];
        }
        let (before_hash, fragment) = match strings::last_index_of_char(remain, b'#') {
            Some(hash) => (&remain[..hash], Some(&remain[hash + 1..])),
            None => (remain, None),
        };
        let (owner, repo) = match strings::last_index_of_char(before_hash, b'/') {
            Some(slash) => (&before_hash[..slash], &before_hash[slash + 1..]),
            None => (&remain[..0], before_hash),
        };

        let mut result = Repository {
            owner: buf.append(owner)?,
            repo: buf.append(repo)?,
            ..Default::default()
        };

        if let Some(fragment) = fragment {
            let fragment = GitFragment::parse(fragment)?;
            result.committish = buf.append(fragment.committish)?;
            if !fragment.path.is_empty() {
                result.path = buf.append(fragment.path)?;
            }
        }

        Ok(result)
    }

    fn fallback_package_name<'a>(&'a self, string_buf: &'a [u8]) -> &'a [u8] {
        // Two directories of one repository are two packages.
        let path = self.path.slice(string_buf);
        if !path.is_empty() {
            return Dependency::lockfile_name_or_unnamed(bun_paths::basename(path));
        }
        let mut repo = self.repo.slice(string_buf);
        if let Some(hash_index) = strings::index_of_char(repo, b'#') {
            repo = &repo[..hash_index as usize];
        }
        Dependency::fallback_package_name(repo)
    }

    fn install_tag<'a>(&'a self, buf: &'a [u8]) -> InstallTag<'a> {
        InstallTag::new(self.resolved.slice(buf), self.path.slice(buf))
    }

    fn format_as(&self, label: &str, buf: &[u8], writer: &mut impl fmt::Write) -> fmt::Result {
        let formatter = Formatter {
            label,
            repository: self,
            buf,
        };
        write!(writer, "{}", formatter)
    }

    fn fmt_store_path<'a>(
        &'a self,
        label: &'a str,
        string_buf: &'a [u8],
    ) -> StorePathFormatter<'a> {
        StorePathFormatter {
            repo: self,
            label,
            string_buf,
        }
    }

    fn fmt<'a>(&'a self, label: &'a str, buf: &'a [u8]) -> Formatter<'a> {
        Formatter {
            repository: self,
            buf,
            label,
        }
    }

    fn resolved_commit<'a>(&'a self, buf: &'a [u8]) -> &'a [u8] {
        commit_of_resolved(self.resolved.slice(buf))
    }

    fn try_ssh(url: &[u8]) -> Option<Vec<u8>> {
        // Do not cast explicit http(s) URLs to SSH
        if url.starts_with(b"http") {
            return None;
        }

        // `git@host:path`. git reads `git@host/path` as a path on this machine.
        if url.starts_with(b"git@")
            && strings::index_of_any(url, b":/").is_some_and(|at| url[at] == b':')
        {
            return Some(url.to_vec());
        }

        if let Some(path) = scp_like_path(url) {
            let host_end = strings::index_of_any(path, b":/").unwrap_or(path.len());
            // A user that looks like a command-line option is kept behind `git@`.
            let has_user = path[0] != b'-' && strings::contains_char(&path[..host_end], b'@');
            let prefix: &[u8] = if has_user { b"ssh://" } else { b"ssh://git@" };
            return Some(scp_like_to_url(prefix, path));
        }

        url.starts_with(b"ssh://").then(|| url.to_vec())
    }

    fn try_https(url: &[u8]) -> Option<Vec<u8>> {
        if url.starts_with(b"http") {
            return Some(url.to_vec());
        }

        if let Some(path) = scp_like_path(url) {
            return Some(scp_like_to_url(b"https://", path));
        }

        let rest = url.strip_prefix(b"ssh://")?;
        // On the hosts that have a shorthand, `git@` is only the ssh account, so https drops it.
        let hosted = rest.strip_prefix(b"git@").filter(|hosted| {
            let host_end = strings::index_of_char_usize(hosted, b'/').unwrap_or(hosted.len());
            hosted_git_info::HostProvider::from_domain(&hosted[..host_end]).is_some()
        });
        Some([b"https://".as_slice(), hosted.unwrap_or(rest)].concat())
    }
}

/// Returns the `host:path` in `url`, which bun.lock writes as `ssh://host:path`. An `ssh://` URL
/// that parses is a real URL instead: its colon comes before a port.
fn scp_like_path(url: &[u8]) -> Option<&[u8]> {
    let path = match url.strip_prefix(b"ssh://") {
        Some(_) if bun_url::whatwg::Parsed::from_utf8(url).is_some() => return None,
        Some(path) => path,
        None => url,
    };
    Dependency::is_scp_like_path(path).then_some(path)
}

/// Turns `host:path` into `<prefix>host/path`. A shorthand host like `github` becomes its domain.
fn scp_like_to_url(prefix: &[u8], url: &[u8]) -> Vec<u8> {
    // The colons inside a bracketed host (`git@[::1]:path`) are part of the host.
    let bracket = match strings::index_of_any(url, b"[:") {
        Some(at) if url[at] == b'[' => strings::index_of_char_usize(url, b']').unwrap_or(0),
        _ => 0,
    };
    let Some(colon) = strings::index_of_char_pos(url, b':', bracket) else {
        return [prefix, url].concat();
    };
    let (host, path) = (&url[..colon], &url[colon + 1..]);
    [prefix, shorthand_domain(host).unwrap_or(host), b"/", path].concat()
}

pub struct StorePathFormatter<'a> {
    repo: &'a Repository,
    label: &'a str,
    string_buf: &'a [u8],
}

impl<'a> fmt::Display for StorePathFormatter<'a> {
    fn fmt(&self, writer: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            writer,
            "{}",
            bun_semver::string::fmt_store_path(self.label.as_bytes())
        )?;

        if !self.repo.owner.is_empty() {
            write!(
                writer,
                "{}",
                self.repo.owner.fmt_store_path(self.string_buf)
            )?;
            // try writer.writeByte(if (this.opts.replace_slashes) '+' else '/');
            writer.write_str("+")?;
        } else if Dependency::is_scp_like_path(self.repo.repo.slice(self.string_buf)) {
            // try writer.print("ssh:{s}", .{if (this.opts.replace_slashes) "++" else "//"});
            writer.write_str("ssh++")?;
        }

        write!(
            writer,
            "{}",
            fmt_store_url(self.repo.repo.slice(self.string_buf))
        )?;

        if !self.repo.resolved.is_empty() {
            writer.write_str("+")?; // this would be '#' but it's not valid on windows
            let resolved = self.repo.resolved_commit(self.string_buf);
            write!(writer, "{}", bun_semver::string::fmt_store_path(resolved))?;
        } else if !self.repo.committish.is_empty() {
            writer.write_str("+")?; // this would be '#' but it's not valid on windows
            write!(
                writer,
                "{}",
                self.repo.committish.fmt_store_path(self.string_buf)
            )?;
        }
        let path = self.repo.path.slice(self.string_buf);
        if !path.is_empty() {
            write!(writer, "{}", BStr::new(&InstallTag::path_key(path)))?;
        }
        Ok(())
    }
}

pub struct Formatter<'a> {
    label: &'a str,
    buf: &'a [u8],
    repository: &'a Repository,
}

impl<'a> fmt::Display for Formatter<'a> {
    fn fmt(&self, writer: &mut fmt::Formatter<'_>) -> fmt::Result {
        debug_assert!(!self.label.is_empty());
        writer.write_str(self.label)?;

        let repo = self.repository.repo.slice(self.buf);
        if !self.repository.owner.is_empty() {
            write!(
                writer,
                "{}",
                BStr::new(self.repository.owner.slice(self.buf))
            )?;
            writer.write_str("/")?;
        } else if Dependency::is_scp_like_path(repo) {
            writer.write_str("ssh://")?;
        }
        write!(writer, "{}", BStr::new(repo))?;

        let mut has_ref = true;
        if !self.repository.resolved.is_empty() {
            writer.write_str("#")?;
            let resolved = self.repository.resolved_commit(self.buf);
            write!(writer, "{}", BStr::new(resolved))?;
        } else if !self.repository.committish.is_empty() {
            writer.write_str("#")?;
            write!(
                writer,
                "{}",
                BStr::new(self.repository.committish.slice(self.buf))
            )?;
        } else {
            has_ref = false;
        }
        // The spelling of pnpm, which `GitFragment` reads back from bun.lock.
        let path = self.repository.path.slice(self.buf);
        if !path.is_empty() {
            writer.write_str(if has_ref { "&path:" } else { "#path:" })?;
            write!(writer, "{}", BStr::new(path))?;
        }
        Ok(())
    }
}
