use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;

use bun_bundler::Transpiler;
use bun_bundler::options::BundleOptions;
use bun_collections::{HashMap, StringSet, index_sort};
use bun_core::{StringOrTinyString, strings};
use bun_output::{declare_scope, scoped_log};
use bun_paths::{Path, basename, components, dirname_or_root, strip_prefix, without_trailing_sep};
use bun_ptr::Interned;
use bun_resolver::fs::{self as fs, DirEntryIterator, EntriesOption, FileSystem};
use bun_sys::{Dir, Fd};

declare_scope!(jest, hidden);

pub(crate) struct Scanner<'a> {
    /// Memory is borrowed.
    pub(crate) exclusion_names: &'a [&'a [u8]],
    /// When this list is empty, no filters are applied.
    /// "test" suffixes (e.g. .spec.*) are always applied when traversing directories.
    pub(crate) filter_names: &'a [Box<[u8]>],
    /// [`filter_globs`] of `filter_names`. A file passes a filter by its text or by its pattern.
    pub(crate) filter_globs: &'a [bun_glob::Prepared<Box<[u8]>>],
    /// `--test-match` or `testMatch`. `None`: a test file has one of [`TEST_NAME_SUFFIXES`]
    /// before its extension.
    pub(crate) test_match: Option<&'a TestMatch>,
    /// Glob patterns for paths to ignore. Matched against the path relative to the
    /// project root (top_level_dir). When a file matches any pattern, it is excluded.
    pub(crate) path_ignore_patterns: &'a [bun_glob::Prepared<&'a [u8]>],
    /// `includeSource`: the source files that can hold their own tests. One that the patterns
    /// name is a test file if its text says so ([`names_in_source_tests`]).
    pub(crate) include_source: Option<&'a TestMatch>,
    pub(crate) dirs_to_scan: Fifo,
    /// Paths to test files found while scanning.
    pub(crate) test_files: Vec<Interned>,
    first_found_by: HashMap<&'static [u8], FoundBy>,
    pub(crate) options: &'a BundleOptions<'a>,
    pub(crate) has_iterated: bool,
    pub(crate) search_count: usize,
    /// The directory being iterated; its fd closes once every child `ScanEntry` has been opened.
    current_dir: Option<Rc<Dir>>,
    /// The path passed to `scan`.
    root_path: Path,
    resolved_root: Option<Rc<ResolvedDir>>,
    /// Ordered by path, shortest first, because `--shard` needs the same result for any `readdir` order.
    symlinked_dirs_to_scan: BTreeMap<(usize, Box<[u8]>), SymlinkedScanEntry>,
    current_symlinked_dir: Option<Rc<ResolvedDir>>,
    /// Real paths of scanned directories that are part of a symlink cycle.
    dirs_in_cycles: StringSet,
    /// Of the `SymlinkToAncestor` entries that were scanned.
    scanned_target_keys: StringSet,
    /// Set while [`Scanner::scan_pattern`] looks for what it matches.
    path_pattern: Option<&'a PathPattern>,
    /// The directories that `path_pattern` matches.
    pattern_dirs: Vec<Box<[u8]>>,
}

#[derive(Clone, Copy, PartialEq)]
enum FoundBy {
    Name,
    Listing,
}

struct ResolvedDir {
    real_path: Box<[u8]>,
    /// The directory this one was listed in, which for a symlink is not the parent of `real_path`.
    parent: Option<Rc<ResolvedDir>>,
}

impl ResolvedDir {
    fn child_at(self: &Rc<Self>, real_path: &[u8]) -> Rc<ResolvedDir> {
        Rc::new(ResolvedDir {
            real_path: real_path.into(),
            parent: Some(Rc::clone(self)),
        })
    }

    fn child_named(self: &Rc<Self>, name: &[u8]) -> Rc<ResolvedDir> {
        self.child_at(&Path::join(&[&self.real_path, name]))
    }

    /// Starts with `self`, like [`bun_paths::ancestors`].
    fn ancestors(&self) -> impl Iterator<Item = &ResolvedDir> {
        core::iter::successors(Some(self), |dir| dir.parent.as_deref())
    }

    fn is_at_or_above_ancestor(&self) -> bool {
        (self.ancestors().skip(1))
            .any(|ancestor| strip_prefix(&ancestor.real_path, &self.real_path).is_some())
    }
}

/// A directory whose path below the root has a symlink in it.
struct SymlinkedScanEntry {
    dir: Rc<ResolvedDir>,
    kind: SymlinkedScanEntryKind,
}

enum SymlinkedScanEntryKind {
    Directory,
    Symlink,
    /// A `Symlink` whose target [`ResolvedDir::is_at_or_above_ancestor`].
    SymlinkToAncestor {
        target_key: Vec<u8>,
    },
    /// A symlink inside a symlinked directory.
    NestedSymlink,
}

// FIFO queue of scan entries (pop_front / push_back).
pub(crate) type Fifo = VecDeque<ScanEntry>;

pub(crate) struct ScanEntry {
    /// `None` for children of the root, which are opened by absolute path.
    pub(crate) relative_dir: Option<Rc<Dir>>,
    // `'static` is sound here: borrows from FileSystem.dirname_store, a
    // process-lifetime arena that is never reset.
    pub(crate) dir_path: &'static [u8],
    pub name: StringOrTinyString,
}

#[derive(thiserror::Error, Debug)]
pub(crate) enum ScanError {
    /// The entrypoint does not exist or does not fit a `PathBuffer`; never returned for subdirectories.
    #[error("DoesNotExist")]
    DoesNotExist,
    #[error("OutOfMemory")]
    OutOfMemory,
}
bun_core::oom_from_alloc!(ScanError);

impl DirEntryIterator for Scanner<'_> {
    fn next(&mut self, entry: &fs::Entry) {
        Scanner::next(self, entry)
    }
}

impl<'a> Scanner<'a> {
    pub(crate) fn init(transpiler: &'a Transpiler, initial_results_capacity: usize) -> Scanner<'a> {
        let results = Vec::with_capacity(initial_results_capacity);
        Scanner {
            exclusion_names: &[],
            filter_names: &[],
            filter_globs: &[],
            test_match: None,
            path_ignore_patterns: &[],
            include_source: None,
            dirs_to_scan: Fifo::new(),
            options: &transpiler.options,
            test_files: results,
            first_found_by: HashMap::new(),
            has_iterated: false,
            search_count: 0,
            current_dir: None,
            root_path: Path::new(),
            resolved_root: None,
            symlinked_dirs_to_scan: BTreeMap::new(),
            current_symlinked_dir: None,
            dirs_in_cycles: StringSet::new(),
            scanned_target_keys: StringSet::new(),
            path_pattern: None,
            pattern_dirs: Vec::new(),
        }
    }

    #[inline]
    pub(crate) fn fs(&self) -> &'static FileSystem {
        FileSystem::get()
    }

    #[inline]
    fn top_level_dir(&self) -> &'static [u8] {
        bun_core::top_level_dir()
    }

    #[inline]
    fn filename_store(&self) -> &'static fs::FilenameStore {
        fs::FilenameStore::instance()
    }

    /// One argument can name a file in the directory that another one names.
    fn add_test_file(&mut self, path: Interned, by: FoundBy) {
        if *self.first_found_by.entry(path.as_bytes()).or_insert(by) == by {
            self.test_files.push(path);
        }
    }

    /// Take the list of test files out of this scanner. Caller owns the returned
    /// allocation.
    pub(crate) fn take_found_test_files(&mut self) -> Box<[Interned]> {
        core::mem::take(&mut self.test_files).into_boxed_slice()
    }

    #[optimize(size)]
    pub(crate) fn scan(&mut self, path_literal: &[u8]) -> Result<(), ScanError> {
        // One of several paths that is not found is no error.
        let cwd = self.top_level_dir();
        let spelling =
            bun_sys::typed_spelling(cwd, path_literal, bun_paths::portable::from_portable_rooted);
        let mut path = Path::resolve(&[cwd, &spelling]);
        path.copy_trailing_sep_from(path_literal);
        if path.len() > bun_paths::MAX_PATH_BYTES {
            return Err(ScanError::DoesNotExist);
        }
        let path: &[u8] = &path;
        self.root_path = Path::from(path);
        self.resolved_root = None;
        self.dirs_in_cycles = StringSet::new();
        self.scanned_target_keys = StringSet::new();

        let root = self
            .read_dir_with_name(path, None)
            .map_err(|_| ScanError::OutOfMemory)?;

        if let EntriesOption::Err(root_err) = root {
            let e = root_err.original_err;
            if e == bun_resolver::Error::Sys(bun_errno::SystemErrno::ENOTDIR) {
                // Nothing is below a file, which is what stands in front of the first `*` of the pattern here.
                if self.path_pattern.is_none() && self.is_test_file(path) {
                    let stored = self
                        .filename_store()
                        .append_slice(path)
                        .map_err(|_| ScanError::OutOfMemory)?;
                    let rel_path = Interned::from_static(stored);
                    self.add_test_file(rel_path, FoundBy::Name);
                }
            } else if e == bun_resolver::Error::Sys(bun_errno::SystemErrno::ENOENT) {
                return Err(ScanError::DoesNotExist);
            } else {
                scoped_log!(
                    jest,
                    "Scanner.readDirWithName('{}') -> {}",
                    bstr::BStr::new(path),
                    root_err.original_err.name()
                );
            }
        }

        while let Some(entry) = self.dirs_to_scan.pop_front() {
            let Some(path2) = fs::join_dir_entry(entry.dir_path, entry.name.slice()) else {
                continue;
            };
            let (parent, rel_path): (Fd, &[u8]) = match &entry.relative_dir {
                Some(parent) => (parent.fd, entry.name.slice()),
                None => (Fd::cwd(), &path2),
            };
            let opened = open_dir(parent, rel_path);
            // Dropping `entry` releases the parent fd once its last child is opened.
            drop(entry);
            if let Ok(dir) = opened {
                self.scan_dir(dir, &path2)?;
            }
        }

        while let Some(((_, dir_path), entry)) = self.symlinked_dirs_to_scan.pop_first() {
            if self.reenters_cycle(&entry) {
                continue;
            }
            if let SymlinkedScanEntryKind::SymlinkToAncestor { target_key } = &entry.kind {
                self.scanned_target_keys.insert(target_key);
            }
            if let Ok(dir) = open_dir(Fd::cwd(), &dir_path) {
                self.current_symlinked_dir = Some(entry.dir);
                let result = self.scan_dir(dir, &dir_path);
                self.current_symlinked_dir = None;
                result?;
            }
        }

        Ok(())
    }

    /// Scans for an argument with `*` that is read as a path. A file that it matches is a test file, whatever its
    /// name, and a directory that it matches is scanned as one that was typed: what the shell makes of the pattern.
    #[cold]
    pub(crate) fn scan_pattern(&mut self, pattern: &'a PathPattern) -> Result<(), ScanError> {
        let first = self.test_files.len();
        let outer = (self.test_match, self.include_source);
        (self.test_match, self.include_source) = (Some(&pattern.matcher), None);
        self.path_pattern = Some(pattern);
        let found = self.scan(&pattern.matcher.root);
        self.path_pattern = None;
        (self.test_match, self.include_source) = outer;
        // `DoesNotExist`: nothing is in front of the first `*`, so nothing matches.
        if let Err(ScanError::OutOfMemory) = found {
            return found;
        }

        let mut dirs = core::mem::take(&mut self.pattern_dirs);
        // A directory comes right before the directories in it.
        index_sort::sort_slice_by(&mut dirs, |a, b| components(a).cmp(components(b)));
        let mut scanned: &[u8] = b"";
        for matched in &dirs {
            if !scanned.is_empty() && strip_prefix(matched, scanned).is_some() {
                continue;
            }
            if let Err(ScanError::OutOfMemory) = self.scan(matched) {
                return Err(ScanError::OutOfMemory);
            }
            scanned = matched;
        }
        // A directory lists its files in no order, and a shell sorts what it expands.
        index_sort::sort_slice_by(&mut self.test_files[first..], |a, b| {
            a.as_bytes().cmp(b.as_bytes())
        });
        Ok(())
    }

    /// Whether a file below the directory at `dir_path` can match `pattern`. A directory that matches it is kept
    /// for [`Scanner::scan_pattern`].
    #[cold]
    fn enters_for_pattern(&mut self, pattern: &PathPattern, dir_path: &[u8]) -> bool {
        let mut buf = bun_paths::path_buffer_pool::get();
        // Longer than a path can be.
        let Some(below) = relative_to(&pattern.matcher.root, dir_path, &mut buf[..]) else {
            return true;
        };
        let below = bun_paths::to_portable(below);
        if pattern.dirs.matches(&below) {
            self.pattern_dirs.push(dir_path.into());
        }
        pattern.dirs.may_match_inside(&below)
    }

    fn scan_dir(&mut self, dir: Dir, path: &[u8]) -> Result<(), ScanError> {
        let path = self
            .fs()
            .dirname_store
            .append_slice(path)
            .map_err(|_| ScanError::OutOfMemory)?;
        let dir = Rc::new(dir);
        self.current_dir = Some(Rc::clone(&dir));
        let result = self.read_dir_with_name(path, Some(dir.fd));
        self.current_dir = None;
        result.map(drop).map_err(|_| ScanError::OutOfMemory)
    }

    /// `symlink_target` is empty unless `dir_path` is a symlink.
    #[cold]
    fn enqueue_symlinked_dir(&mut self, dir_path: &[u8], symlink_target: &[u8]) {
        let entry = if let Some(parent) = &self.current_symlinked_dir {
            let entry = if symlink_target.is_empty() {
                SymlinkedScanEntry {
                    dir: parent.child_named(basename(dir_path)),
                    kind: SymlinkedScanEntryKind::Directory,
                }
            } else {
                SymlinkedScanEntry {
                    dir: parent.child_at(symlink_target),
                    kind: SymlinkedScanEntryKind::NestedSymlink,
                }
            };
            if let Some(cycle_start) =
                (parent.ancestors()).position(|ancestor| ancestor.real_path == entry.dir.real_path)
            {
                for dir in parent.ancestors().take(cycle_start + 1) {
                    self.dirs_in_cycles.insert(&dir.real_path);
                }
                return;
            }
            entry
        } else {
            let parent = self.resolve_from_root(dirname_or_root(dir_path));
            let dir = parent.child_at(symlink_target);
            let kind = if dir.is_at_or_above_ancestor() {
                SymlinkedScanEntryKind::SymlinkToAncestor {
                    target_key: self.target_key(dir_path, symlink_target),
                }
            } else {
                SymlinkedScanEntryKind::Symlink
            };
            SymlinkedScanEntry { dir, kind }
        };
        self.symlinked_dirs_to_scan
            .insert((dir_path.len(), dir_path.into()), entry);
    }

    /// `dir_path` has no symlink in it below the root.
    fn resolve_from_root(&mut self, dir_path: &[u8]) -> Rc<ResolvedDir> {
        let root = self.resolved_root.get_or_insert_with(|| {
            let mut buf = bun_paths::path_buffer_pool::get();
            let real_path = open_dir(Fd::cwd(), &self.root_path)
                .and_then(|root| bun_sys::get_fd_path(root.fd, &mut buf))
                .map_or(self.root_path.as_bytes(), |real_path| real_path);
            Rc::new(ResolvedDir {
                real_path: real_path.into(),
                parent: None,
            })
        });
        components(strip_prefix(dir_path, &self.root_path).unwrap_or_default())
            .fold(Rc::clone(root), |dir, name| dir.child_named(name))
    }

    /// Equal for symlinks to one target below which every filter matches the same files.
    fn target_key(&self, symlink_path: &[u8], symlink_target: &[u8]) -> Vec<u8> {
        let mut rel_path = Path::relative(self.top_level_dir(), symlink_path);
        rel_path.push_trailing_sep();
        let mut key = symlink_target.to_vec();
        for filter_name in self.filter_names {
            let matched_len = if strings::index_of(&rel_path, filter_name).is_some() {
                filter_name.len()
            } else {
                (1..filter_name.len())
                    .rfind(|&len| strings::ends_with(&rel_path, &filter_name[..len]))
                    .unwrap_or(0)
            };
            key.extend_from_slice(&matched_len.to_ne_bytes());
        }
        // What a pattern matches below a symlink depends on the whole path of the symlink, so with a pattern no two
        // symlinks have a key in common.
        if !self.filter_globs.is_empty() || self.path_pattern.is_some() {
            key.extend_from_slice(&rel_path);
        }
        key
    }

    /// The ancestor check alone leaves n! paths through n directories that symlink to each other.
    fn reenters_cycle(&self, entry: &SymlinkedScanEntry) -> bool {
        let is_in_cycle = |dir: &ResolvedDir| self.dirs_in_cycles.contains(&dir.real_path);
        is_in_cycle(&entry.dir)
            && match &entry.kind {
                SymlinkedScanEntryKind::Directory | SymlinkedScanEntryKind::Symlink => false,
                SymlinkedScanEntryKind::SymlinkToAncestor { target_key } => {
                    self.scanned_target_keys.contains(target_key)
                }
                SymlinkedScanEntryKind::NestedSymlink => {
                    entry.dir.parent.as_deref().is_some_and(is_in_cycle)
                        || entry.dir.is_at_or_above_ancestor()
                }
            }
    }

    /// `handle` stays owned by the caller; the resolver caches the listing but not the fd.
    #[optimize(size)]
    fn read_dir_with_name(
        &mut self,
        name: &[u8],
        handle: Option<Fd>,
    ) -> crate::Result<&'static EntriesOption> {
        self.has_iterated = false;
        let listing = (self.fs().fs).read_directory_with_iterator(name, handle, 0, false, self)?;

        // The resolver doesn't iterate a listing that it has cached, such as that of the cwd.
        if !self.has_iterated
            && let EntriesOption::Entries(entries) = listing
        {
            // The order of the map is not stable, and regression/issue/26851 relies on the order of names.
            let mut entries: Vec<&fs::Entry> = entries.data.values().copied().collect();
            index_sort::sort_slice_by(&mut entries, |a, b| {
                a.base_lowercase().cmp(b.base_lowercase())
            });
            for entry in entries {
                self.next(entry);
            }
        }
        Ok(listing)
    }

    pub(crate) fn could_be_test_file<const NEEDS_TEST_SUFFIX: bool>(&self, name: &[u8]) -> bool {
        let extname = bun_paths::extension(name);
        if extname.is_empty() || !self.options.loader(extname).is_javascript_like() {
            return false;
        }
        if !NEEDS_TEST_SUFFIX {
            return true;
        }
        let name_without_extension = &name[..name.len() - extname.len()];
        for suffix in TEST_NAME_SUFFIXES {
            if strings::ends_with(name_without_extension, suffix) {
                return true;
            }
        }

        false
    }

    pub(crate) fn does_absolute_path_match_filter(&self, name: &[u8]) -> bool {
        if self.filter_names.is_empty() {
            return true;
        }

        for filter_name in self.filter_names {
            if strings::starts_with(name, filter_name) {
                return true;
            }
        }

        false
    }

    pub(crate) fn does_path_match_filter(&self, name: &[u8]) -> bool {
        if self.filter_names.is_empty() {
            return true;
        }

        for filter_name in self.filter_names {
            if strings::index_of(name, filter_name).is_some() {
                return true;
            }
        }

        false
    }

    /// Whether a filter with `*` in it matches `path`, which is relative to the project root.
    fn does_path_match_filter_glob(&self, path: &[u8]) -> bool {
        (self.filter_globs.iter()).any(|glob| glob.r#match(path).matches())
    }

    /// Returns true if the given path matches any of the path ignore patterns.
    /// The path is matched as a relative path from the project root.
    #[optimize(size)]
    pub(crate) fn matches_path_ignore_pattern(&self, abs_path: &[u8]) -> bool {
        if self.path_ignore_patterns.is_empty() {
            return false;
        }
        let mut relative = Path::relative(self.top_level_dir(), abs_path);
        relative.extend_from_slice(b"/");
        let rel_path = &relative[..relative.len() - 1];
        let rel_with_slash = (!rel_path.is_empty()).then_some(relative.as_bytes());

        for pattern in self.path_ignore_patterns {
            if pattern.r#match(rel_path).matches() {
                return true;
            }
            // Only try trailing separator for ** patterns (e.g. "vendor/**").
            // Single-star patterns like "vendor/*" must not prune entire
            // directories because * doesn't cross directory boundaries.
            if let Some(p) = rel_with_slash {
                if strings::index_of(pattern.pattern(), b"**").is_some() {
                    if pattern.r#match(p).matches() {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// `path` is absolute.
    pub(crate) fn is_test_file(&self, path: &[u8]) -> bool {
        self.could_be_test_file::<false>(path)
            && (self.does_path_match_filter(path)
                || !self.filter_globs.is_empty()
                    && self
                        .does_path_match_filter_glob(&Path::relative(self.top_level_dir(), path)))
            && !self.matches_path_ignore_pattern(path)
    }

    fn next(&mut self, entry: &fs::Entry) {
        let name = entry.base_lowercase();
        self.has_iterated = true;
        match entry.kind(&self.fs().fs, false) {
            fs::EntryKind::Dir => {
                if name.first() == Some(&b'.') || name == b"node_modules" {
                    return;
                }

                debug_assert!(strings::index_of(name, bun_paths::NODE_MODULES_NEEDLE).is_none());

                for exclude_name in self.exclusion_names {
                    if strings::eql(exclude_name, name) {
                        return;
                    }
                }

                let Some(dir_path) = entry.build_abs_path() else {
                    return;
                };
                // Prune ignored directory trees early so we never traverse them.
                if self.matches_path_ignore_pattern(&dir_path) {
                    return;
                }
                if let Some(pattern) = self.path_pattern
                    && !self.enters_for_pattern(pattern, &dir_path)
                {
                    return;
                }

                self.search_count += 1;

                let symlink_target = entry.symlink(&self.fs().fs, false);
                if !symlink_target.is_empty() || self.current_symlinked_dir.is_some() {
                    self.enqueue_symlinked_dir(&dir_path, symlink_target);
                    return;
                }

                self.dirs_to_scan.push_back(ScanEntry {
                    relative_dir: self.current_dir.clone(),
                    name: entry.base_,
                    dir_path: entry.dir,
                });
            }
            fs::EntryKind::File => {
                // already seen it!
                if entry.has_abs_path() {
                    return;
                }

                self.search_count += 1;
                let has_test_name = match self.test_match {
                    // The patterns are about the path, which is joined below.
                    Some(test_match) if !test_match.keeps_default_names() => {
                        self.could_be_test_file::<false>(name)
                    }
                    _ => self.could_be_test_file::<true>(name),
                };
                // `includeSource` can name a file that has no test name.
                if !has_test_name
                    && (self.include_source.is_none() || !self.could_be_test_file::<false>(name))
                {
                    return;
                }

                let Some(path) = fs::join_dir_entry(entry.dir, entry.base()) else {
                    return;
                };
                let path: &[u8] = &path;

                let is_test_by_name = has_test_name
                    && self
                        .test_match
                        .is_none_or(|test_match| test_match.matches(path));
                if !is_test_by_name
                    && !self
                        .include_source
                        .is_some_and(|include_source| include_source.matches(path))
                {
                    return;
                }

                if !self.does_absolute_path_match_filter(path) {
                    let relative = Path::relative(self.top_level_dir(), path);
                    if !self.does_path_match_filter(&relative)
                        && !self.does_path_match_filter_glob(&relative)
                    {
                        return;
                    }
                }

                if self.matches_path_ignore_pattern(path) {
                    return;
                }

                // Read last: only a file that every other rule lets through is opened.
                if !is_test_by_name && !file_names_in_source_tests(path) {
                    return;
                }

                let abs_path = entry.abs_path_or_fill(|| path);
                self.add_test_file(abs_path, FoundBy::Listing);
            }
            fs::EntryKind::Dangling => {}
        }
    }
}

fn open_dir(parent: Fd, path: &[u8]) -> bun_sys::Result<Dir> {
    #[cfg(not(windows))]
    let opened = bun_sys::open_dir_at(parent, path);
    #[cfg(windows)]
    let opened = bun_sys::open_dir_no_renaming_or_deleting_windows(parent, path);
    opened.map(Dir::from_fd)
}

pub(crate) const TEST_NAME_SUFFIXES: [&[u8]; 4] = [b".test", b"_test", b".spec", b"_spec"];

/// Whether an argument is a pattern: it has `*` in it, and no file or directory has that name. A name has no `*` on
/// Windows.
fn is_pattern(argument: &[u8]) -> bool {
    strings::contains_char(argument, b'*')
        && (cfg!(windows)
            || !bun_sys::exists(&Path::resolve(&[bun_core::top_level_dir(), argument])))
}

/// The patterns of the filters in `typed`: of each one that [`is_pattern`], and of the same for what is below a
/// directory that it matches. Only `*` is special in them: [`bun_glob::star_only`].
pub(crate) fn filter_globs(typed: &[Box<[u8]>]) -> Vec<bun_glob::Prepared<Box<[u8]>>> {
    let mut globs = Vec::new();
    for filter in typed {
        if !is_pattern(filter) {
            continue;
        }
        let glob = bun_glob::star_only(filter);
        let below = [without_trailing_sep(&glob), b"/**"].concat();
        globs.push(bun_glob::Prepared::new(glob.into_boxed_slice()));
        globs.push(bun_glob::Prepared::new(below.into_boxed_slice()));
    }
    globs
}

/// Whether `argument` has `*` in it, and also what a glob of `testMatch` reads and [`bun_glob::star_only`] takes
/// for text.
pub(crate) fn has_unread_glob_syntax(argument: &[u8]) -> bool {
    strings::contains_char(argument, b'*')
        && (strings::index_of_any(argument, b"{?").is_some()
            || argument.starts_with(b"!")
            || bun_glob::has_extglob_prefix(argument))
}

/// An argument that is read as a path and [`is_pattern`]. As in a shell, its `*` takes no name that starts with
/// `.`, and with a separator at its end it matches directories only.
pub(crate) struct PathPattern {
    /// Stands where `testMatch` does while the scan is for the pattern. Its root is the directory in front of the
    /// first `*`.
    matcher: TestMatch,
    /// Says which directories below that root the pattern matches, and which can hold a match. It reads `/` only.
    dirs: bun_glob::Pattern,
}

impl PathPattern {
    /// One for each pattern in `typed`, at the index of the argument. Empty without a `*`.
    pub(crate) fn of_each(typed: &[Box<[u8]>]) -> Vec<Option<PathPattern>> {
        if !typed
            .iter()
            .any(|argument| strings::contains_char(argument, b'*'))
        {
            return Vec::new();
        }
        (typed.iter())
            .map(|argument| is_pattern(argument).then(|| PathPattern::new(argument)))
            .collect()
    }

    fn new(argument: &[u8]) -> PathPattern {
        let star = strings::index_of_char_usize(argument, b'*').unwrap_or(argument.len());
        let last_sep = argument[..star].iter().rposition(|&c| bun_paths::is_sep(c));
        let (head, rest) = argument.split_at(last_sep.map_or(0, |at| at + 1));
        let cwd = bun_core::top_level_dir();
        let head = bun_sys::typed_spelling(cwd, head, bun_paths::portable::from_portable_rooted);
        let glob = bun_glob::star_only(rest);
        let dots = bun_glob::Dots::Hide;
        PathPattern {
            dirs: bun_glob::Pattern::with_dots(without_trailing_sep(&glob), dots),
            matcher: TestMatch {
                patterns: vec![Pattern {
                    glob: bun_glob::Prepared::new(glob.into_boxed_slice()),
                    negated: false,
                }],
                only_excludes: false,
                root: Path::resolve(&[cwd, &head]).as_bytes().into(),
                dots,
            },
        }
    }
}

/// What the text of a file with in-source tests has in it. Vitest looks for the same.
const IN_SOURCE_TESTS: &[u8] = b"import.meta.vitest";

/// Whether `text` is of a file with in-source tests: it names `import.meta.vitest`, which is
/// the `"vitest"` module in the test file that runs and `undefined` in every other module.
pub(crate) fn names_in_source_tests(text: &[u8]) -> bool {
    strings::contains(text, IN_SOURCE_TESTS)
}

/// [`names_in_source_tests`] of the file at `path`, read in pieces up to the first that has the
/// text. `includeSource` can match anything that has the name of a source file, so what is not
/// a regular file is not read: a FIFO has no end, and nothing may be at its other end.
pub(crate) fn file_names_in_source_tests(path: &[u8]) -> bool {
    use bun_sys::{File, FileKind, O};
    let Ok(file) = File::openat(Fd::cwd(), path, O::RDONLY | O::NONBLOCK | O::NOCTTY, 0) else {
        return false;
    };
    if !file.kind().is_ok_and(|kind| kind == FileKind::File) {
        return false;
    }
    let mut piece = vec![0u8; 64 * 1024];
    let mut kept = 0;
    loop {
        let read = match file.read(&mut piece[kept..]) {
            Ok(0) | Err(_) => return false,
            Ok(read) => read,
        };
        let len = kept + read;
        if names_in_source_tests(&piece[..len]) {
            return true;
        }
        // The text can lie across two pieces.
        kept = len.min(IN_SOURCE_TESTS.len() - 1);
        piece.copy_within(len - kept..len, 0);
    }
}

/// Whether the name of the file at `path` ends in one of [`TEST_NAME_SUFFIXES`] before its
/// extension.
pub(crate) fn has_test_suffix(path: &[u8]) -> bool {
    let name_without_extension = &path[..path.len() - bun_paths::extension(path).len()];
    TEST_NAME_SUFFIXES
        .iter()
        .any(|suffix| strings::ends_with(name_without_extension, suffix))
}

/// Which files are tests, when `--test-match` or `testMatch` says so: for a scan, and for
/// `coverageSkipTestFiles`.
pub(crate) struct TestFiles {
    /// `--test-match`.
    flag: Option<TestMatch>,
    /// `testMatch` in bunfig.toml.
    config: Option<TestMatch>,
}

impl TestFiles {
    /// `None` without either list: the default names apply everywhere. `root` is `[test] root`.
    pub(crate) fn new(
        flag: &[Box<[u8]>],
        config: &[Box<[u8]>],
        top_level_dir: &[u8],
        root: &[u8],
    ) -> Option<TestFiles> {
        if flag.is_empty() && config.is_empty() {
            return None;
        }
        Some(TestFiles {
            flag: TestMatch::new(flag, top_level_dir, root),
            config: TestMatch::new(config, top_level_dir, root),
        })
    }

    /// The list a scan asks. `--test-match` replaces `testMatch`.
    pub(crate) fn scanned(&self) -> Option<&TestMatch> {
        self.flag.as_ref().or(self.config.as_ref())
    }

    /// Whether `coverageSkipTestFiles` leaves the file at `path` out. It is a test of this run,
    /// or one of the tests that `--test-match` did not ask for this time: what `testMatch`
    /// names, or without it the default names.
    pub(crate) fn names(&self, path: &[u8]) -> bool {
        let named_by = |list: &TestMatch| {
            list.matches(path) && (!list.keeps_default_names() || has_test_suffix(path))
        };
        match (&self.flag, &self.config) {
            (Some(flag), None) => named_by(flag) || has_test_suffix(path),
            (Some(flag), Some(config)) => named_by(flag) || named_by(config),
            (None, Some(config)) => named_by(config),
            (None, None) => has_test_suffix(path),
        }
    }
}

/// One list of `testMatch` globs.
pub(crate) struct TestMatch {
    patterns: Vec<Pattern>,
    /// Every pattern takes paths away, so the list starts from the default names.
    only_excludes: bool,
    /// The project root when the run started, without a separator at its end. A test can
    /// `process.chdir()`, and the patterns must keep their meaning.
    root: Box<[u8]>,
    /// What a `*` does with a name that starts with `.`. It takes one, except in a [`PathPattern`].
    dots: bun_glob::Dots,
}

struct Pattern {
    glob: bun_glob::Prepared<Box<[u8]>>,
    /// Takes paths away: an odd number of `!` in front, or a `!(...)` group in front, which
    /// Jest counts as a negation too.
    negated: bool,
}

impl TestMatch {
    /// The patterns of `includeSource`, which are read the way those of `testMatch` are. A
    /// list that only takes files away names none.
    pub(crate) fn of_include_source(
        patterns: &[Box<[u8]>],
        top_level_dir: &[u8],
        root: &[u8],
    ) -> Option<TestMatch> {
        TestMatch::new(patterns, top_level_dir, root).filter(|list| !list.only_excludes)
    }

    fn new(patterns: &[Box<[u8]>], top_level_dir: &[u8], root: &[u8]) -> Option<TestMatch> {
        if patterns.is_empty() {
            return None;
        }
        let is_separator = |byte: &u8| *byte == b'/' || (cfg!(windows) && *byte == b'\\');
        let without_end_separators = |path: &[u8]| -> usize {
            path.iter()
                .rposition(|byte| !is_separator(byte))
                .map_or(0, |last| last + 1)
        };
        let project = &top_level_dir[..without_end_separators(top_level_dir)];

        // What `<rootDir>` stands for: nothing, or `[test] root` from the project root.
        let mut root_dir: Vec<u8> = Vec::new();
        if !root.is_empty() {
            let absolute = Path::resolve(&[top_level_dir, root]);
            let absolute = absolute.as_bytes();
            let absolute = &absolute[..without_end_separators(absolute)];
            let mut buf = bun_paths::path_buffer_pool::get();
            if let Some(relative) = relative_to(project, absolute, &mut buf[..]) {
                if !relative.is_empty() {
                    root_dir = escaped(relative);
                    root_dir.push(b'/');
                }
            }
        }

        let patterns: Vec<Pattern> = patterns
            .iter()
            .map(|pattern| Pattern::new(pattern, &root_dir))
            .collect();
        Some(TestMatch {
            only_excludes: patterns.iter().all(|pattern| pattern.negated),
            patterns,
            root: Box::from(project),
            dots: bun_glob::Dots::Match,
        })
    }

    /// With only `!` patterns, a test also needs one of [`TEST_NAME_SUFFIXES`]. A scan and
    /// `coverageSkipTestFiles` each have their own way to ask for that.
    pub(crate) fn keeps_default_names(&self) -> bool {
        self.only_excludes
    }

    /// Whether the patterns take the file at `path`, which is absolute, for a test.
    ///
    /// Jest's rule for `testMatch`: the patterns are asked in order and the last one that has a
    /// say decides. A pattern has a say on the paths it matches, a negated one on the paths it
    /// rejects.
    pub(crate) fn matches(&self, path: &[u8]) -> bool {
        // A module that is no file has no place in the project: a `data:` URL, for one.
        if !bun_paths::is_absolute(path) {
            return false;
        }
        let mut buf = bun_paths::path_buffer_pool::get();
        let Some(relative_path) = relative_to(&self.root, path, &mut buf[..]) else {
            return false;
        };
        let mut kept: Option<bool> = None;
        for pattern in &self.patterns {
            let matched = (pattern.glob)
                .match_with(relative_path, self.dots)
                .matches();
            if pattern.negated {
                if !matched {
                    kept = Some(false);
                }
            } else if matched {
                kept = Some(true);
            }
        }
        if self.only_excludes {
            kept != Some(false)
        } else {
            kept == Some(true)
        }
    }
}

impl Pattern {
    /// `root_dir` is what `<rootDir>` stands for, as a glob.
    fn new(pattern: &[u8], root_dir: &[u8]) -> Pattern {
        let bangs = pattern.iter().take_while(|byte| **byte == b'!').count();
        let (bangs, rest) = pattern.split_at(bangs);
        let mut glob = bangs.to_vec();

        // A path relative to the project starts with neither prefix. Jest configs have `<rootDir>`.
        let (rest, has_prefix) = if let Some(rest) = rest.strip_prefix(b"<rootDir>") {
            glob.extend_from_slice(root_dir);
            (rest.strip_prefix(b"/").unwrap_or(rest), true)
        } else if let Some(rest) = rest.strip_prefix(b"./") {
            (rest, true)
        } else {
            (rest, false)
        };

        let is_after_bang = !has_prefix && !bangs.is_empty();
        let rest = with_bare_groups(rest, is_after_bang);
        // What stood behind the prefix is not part of the `!`s in front of it: `!./(old)/**` is
        // not the group `!(old)`, and `./!important/**` is not a negation.
        let joins_the_bangs = match rest.first() {
            Some(b'!') => true,
            Some(b'(') => !bangs.is_empty(),
            _ => false,
        };
        if has_prefix && glob.len() == bangs.len() && joins_the_bangs {
            glob.push(b'\\');
        }
        glob.extend_from_slice(&rest);

        // The same count as the matcher's, where the `!` of a `!(...)` group is not a negation.
        let bangs = glob.iter().take_while(|byte| **byte == b'!').count();
        let group = usize::from(bangs > 0 && glob.get(bangs) == Some(&b'('));
        Pattern {
            negated: (bangs - group) % 2 == 1 || group == 1,
            glob: bun_glob::Prepared::new(glob.into_boxed_slice()),
        }
    }
}

/// Jest's matcher reads `(spec|test)` as the group `@(spec|test)`, and `Bun.Glob` as text. Jest
/// lists are full of them, so a group that has alternatives and no prefix gets the `@`.
/// Parentheses without a `|` stay text: `app/(marketing)/**` is a directory.
fn with_bare_groups(glob: &[u8], is_after_bang: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(glob.len() + 2);
    // The byte before, unless it was escaped.
    let mut before = is_after_bang.then_some(b'!');
    let mut at = 0;
    while at < glob.len() {
        let byte = glob[at];
        if byte == b'\\' {
            out.extend_from_slice(&glob[at..(at + 2).min(glob.len())]);
            before = None;
            at += 2;
            continue;
        }
        if byte == b'[' {
            // A class is copied as it is: `[(|]` has no group in it. The first byte of a class
            // can be a `]`.
            let class_start = at + 2;
            if let Some(close) = (class_start..glob.len()).find(|i| glob[*i] == b']') {
                out.extend_from_slice(&glob[at..=close]);
                before = Some(b']');
                at = close + 1;
                continue;
            }
        }
        let has_prefix = matches!(before, Some(b'?' | b'*' | b'+' | b'@' | b'!'));
        if byte == b'(' && !has_prefix && has_alternatives(&glob[at..]) {
            out.push(b'@');
        }
        out.push(byte);
        before = Some(byte);
        at += 1;
    }
    out
}

/// Whether the group that `glob` starts with has a `|` in it, at any depth.
fn has_alternatives(glob: &[u8]) -> bool {
    let mut depth = 0usize;
    let mut found = false;
    let mut at = 0;
    while at < glob.len() {
        match glob[at] {
            b'\\' => at += 1,
            b'[' => {
                if let Some(close) = (at + 2..glob.len()).find(|i| glob[*i] == b']') {
                    at = close;
                }
            }
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return found;
                }
            }
            b'|' => found = true,
            _ => {}
        }
        at += 1;
    }
    // Never closed: text.
    false
}

/// `path` as a glob that matches only it, with `/` between its parts.
fn escaped(path: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(path.len());
    for &byte in path {
        let byte = if cfg!(windows) && byte == b'\\' {
            b'/'
        } else {
            byte
        };
        if matches!(
            byte,
            b'\\' | b'*' | b'?' | b'[' | b']' | b'{' | b'}' | b'(' | b')' | b'!'
        ) {
            out.push(b'\\');
        }
        out.push(byte);
    }
    out
}

/// `path` from the directory `root`. Both are absolute and normalized, and `root` has no
/// separator at its end. `None` when the answer does not fit `buf`.
///
/// Not `Path::relative`, which allocates. This is asked for every module that a test loads,
/// and nearly every answer is a slice of `path`.
fn relative_to<'a>(root: &[u8], path: &'a [u8], buf: &'a mut [u8]) -> Option<&'a [u8]> {
    let is_separator = |byte: u8| byte == b'/' || (cfg!(windows) && byte == b'\\');
    let is_same = |a: u8, b: u8| {
        a == b
            || (is_separator(a) && is_separator(b))
            || (cfg!(windows) && a.eq_ignore_ascii_case(&b))
    };

    // How much of `root` the two have in common, ending where a directory ends.
    let mut shared = 0;
    let mut at = 0;
    loop {
        if at == root.len() {
            if at == path.len() || is_separator(path[at]) {
                shared = at;
            }
            break;
        }
        if at == path.len() {
            if is_separator(root[at]) {
                shared = at;
            }
            break;
        }
        if !is_same(root[at], path[at]) {
            break;
        }
        if is_separator(root[at]) {
            shared = at;
        }
        at += 1;
    }

    let below = &path[shared..];
    let below = match below.iter().position(|byte| !is_separator(*byte)) {
        Some(start) => &below[start..],
        None => b"",
    };
    // Inside the root, which is nearly every path: the rest of it.
    if shared == root.len() {
        return Some(below);
    }
    let above = root[shared..]
        .split(|byte| is_separator(*byte))
        .filter(|part| !part.is_empty())
        .count();
    let len = above * 3 + below.len();
    if len > buf.len() {
        return None;
    }
    for up in buf[..above * 3].as_chunks_mut::<3>().0 {
        *up = *b"../";
    }
    buf[above * 3..len].copy_from_slice(below);
    Some(&buf[..len])
}
