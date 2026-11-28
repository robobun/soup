//! What `findPackageJSON()` of `node:module` asks the resolver.
//!
//! Node.js reads a `package.json` once and keeps it, and it keeps too that a path has none. Here a
//! `package.json` that the directory cache has read is kept, with what it says, which is what
//! `import` read. A directory without one is asked of the file system on every call: the cache can
//! have listed the directory long before the first call, when Node.js would not have asked yet.

use bun_core::strings;
use bun_errno::SystemErrno;
use bun_paths::Path;
use bun_sys::{E, ExistsAtType, Fd};

use crate::dir_info::DirInfoRef;
use crate::fs::EntryKind;
use crate::package_json::PackageJSON;
use crate::resolver::Resolver;

/// The `package.json` of a directory that has one.
pub enum Manifest {
    /// As `import` read it. The directory cache keeps it.
    Parsed(&'static PackageJSON),
    /// Read for this call, where the cache cannot keep it: it cannot list the directory, or its
    /// listing has another entry under this name in another case.
    Read { name: Box<[u8]>, has_exports: bool },
    /// Not read: this program does not load them (an executable of `bun build --compile` that
    /// was not built to).
    Unread,
}

impl Manifest {
    /// Whether `import` of `name` from inside this package is the package itself. Node.js asks for
    /// an "exports" that is a string, an array or an object:
    /// https://github.com/nodejs/node/blob/v26.12.1/src/node_modules.cc#L157-L178
    pub fn is_self_reference(&self, name: &[u8]) -> bool {
        let (own_name, has_exports) = match self {
            Manifest::Parsed(package_json) => (
                &package_json.name[..],
                package_json
                    .exports
                    .as_ref()
                    .is_some_and(|exports| exports.is_string_array_or_object),
            ),
            Manifest::Read { name, has_exports } => (&name[..], *has_exports),
            Manifest::Unread => return false,
        };
        !name.is_empty() && own_name == name && has_exports
    }
}

/// The closest directory with a `package.json`.
pub struct PackageScope {
    /// Without a separator at the end, unless it is a root.
    pub dir: Path,
    pub manifest: Manifest,
}

/// Why a `package.json` that is there does not answer.
pub enum PackageScopeError {
    /// Its text is no manifest.
    Invalid { package_json: Path },
    /// The file system refused to read it.
    Unreadable {
        package_json: Path,
        error: bun_sys::Error,
    },
}

impl Resolver<'_> {
    /// The closest `package.json` at or above the directory `dir`, which need not exist. The
    /// search ends without an answer at a directory named `node_modules`: nothing above it
    /// answers for what is inside of it.
    ///
    /// Node.js goes on after a `package.json` that it throws for, and throws when the search has
    /// ended. So the error is for the last such file on the way up, also if one above it answers.
    ///
    /// `tries_root`: Node.js looks into the root directory for the package scope of a module
    /// (`GetPackageScopeConfig`), and does not for the `package.json` closest to a path
    /// (`TraverseParent`):
    /// https://github.com/nodejs/node/blob/v26.12.1/src/node_modules.cc#L366-L406
    /// https://github.com/nodejs/node/blob/v26.12.1/src/node_modules.cc#L465-L551
    pub fn package_scope(
        &mut self,
        dir: &[u8],
        tries_root: bool,
    ) -> Result<Option<PackageScope>, PackageScopeError> {
        if !bun_paths::is_absolute(dir) {
            return Ok(None);
        }
        let start = Path::resolve(&[dir]);
        let mut refused = None;
        let mut found = None;
        for dir in bun_paths::ancestors(&start[..]) {
            if bun_paths::basename(dir) == b"node_modules" {
                break;
            }
            if !tries_root && dir == bun_paths::root(dir) {
                break;
            }
            // No directory has a NUL in its name.
            if strings::contains_char(dir, 0) {
                continue;
            }
            if let Some(manifest) = self.kept_manifest(dir) {
                found = Some(PackageScope {
                    dir: Path::from(dir),
                    manifest: Manifest::Parsed(manifest),
                });
                break;
            }
            let package_json = Path::from_parts(&[dir, b"package.json"]);
            match bun_sys::exists_at_type(Fd::cwd(), &package_json) {
                Ok(ExistsAtType::File) => {}
                Ok(ExistsAtType::Directory) => continue,
                Err(error) => {
                    if !matches!(error.get_errno(), E::ENOENT | E::ENOTDIR) {
                        refused = Some(PackageScopeError::Unreadable {
                            package_json,
                            error,
                        });
                    }
                    continue;
                }
            }
            match self.manifest_in(dir, package_json) {
                Ok(Some(manifest)) => {
                    found = Some(PackageScope {
                        dir: Path::from(dir),
                        manifest,
                    });
                    break;
                }
                Ok(None) => {}
                Err(error) => refused = Some(error),
            }
        }
        match refused {
            Some(error) => Err(error),
            None => Ok(found),
        }
    }

    /// What the `package.json` of `dir` says. `None`: the file is gone since it was asked for.
    fn manifest_in(
        &mut self,
        dir: &[u8],
        package_json: Path,
    ) -> Result<Option<Manifest>, PackageScopeError> {
        if !self.opts.load_package_json {
            return Ok(Some(Manifest::Unread));
        }
        // The first listing of a directory reads its `package.json`, as for an `import`.
        let listed = self.read_dir_info(dir).ok().flatten();
        if let Some(manifest) = listed.and_then(|dir_info| dir_info.package_json) {
            return Ok(Some(Manifest::Parsed(manifest)));
        }
        // The cache has no manifest for a file that is there. Only the file tells why, and
        // Node.js too reads a file that it refused again on every call.
        let contents = match self
            .caches
            .fs
            .read_file_and_close(&package_json, Fd::INVALID)
        {
            Ok(contents) => contents,
            Err(crate::Error::Sys(
                SystemErrno::ENOENT | SystemErrno::ENOTDIR | SystemErrno::EISDIR,
            )) => return Ok(None),
            Err(error) => {
                let errno = match error {
                    crate::Error::Sys(errno) => errno,
                    _ => SystemErrno::EIO,
                };
                return Err(PackageScopeError::Unreadable {
                    package_json,
                    error: bun_sys::Error::from_code_int(errno as _, bun_sys::Tag::read),
                });
            }
        };
        let Some((name, has_exports)) = PackageJSON::read_identity(self, &contents) else {
            return Err(PackageScopeError::Invalid { package_json });
        };
        // The file is a manifest, so the cache is behind it, if another listing can give the
        // cache the manifest. That listing happens once for each change of the file: what the
        // cache had of the directory is never freed.
        if listed.is_some_and(|dir_info| self.would_keep_manifest(dir_info)) {
            self.bust_dir_cache(dir);
            let relisted = self.read_dir_info(dir).ok().flatten();
            if let Some(manifest) = relisted.and_then(|dir_info| dir_info.package_json) {
                return Ok(Some(Manifest::Parsed(manifest)));
            }
        }
        Ok(Some(Manifest::Read { name, has_exports }))
    }

    /// Whether a listing of the directory now gives the cache the `package.json`: the listing
    /// that it has is without the file, or has the file under this very name. An entry of
    /// another case under the name hides the file from the cache for good.
    fn would_keep_manifest(&self, dir_info: DirInfoRef) -> bool {
        let Some(lookup) = dir_info.get_entry(self.generation, b"package.json") else {
            return true;
        };
        let entry = lookup.entry();
        entry.base() == b"package.json"
            && entry.kind(&self.fs_ref().fs, self.store_fd) == EntryKind::File
    }

    /// The manifest that the cache has read in `dir`, without a look at the file system.
    fn kept_manifest(&mut self, dir: &[u8]) -> Option<&'static PackageJSON> {
        if !self.opts.load_package_json {
            return None;
        }
        let _unlock = self.mutex.lock_guard();
        let dir = bun_paths::without_trailing_sep(dir);
        self.dir_cache_mut().get(dir)?.package_json
    }
}
