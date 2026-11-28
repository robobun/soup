use std::borrow::Cow;

use crate::bindgen::{JsLocal, JsScope};
use crate::{
    self as jsc, JSArray, JSGlobalObject, JSValue, JsResult, StringJsc, Strong, SysErrorJsc as _,
    VirtualMachineRef as VirtualMachine,
};
use bstr::BStr;
use bun_ast::Loader;
use bun_bundler::options::DEFAULT_LOADERS;
use bun_core::{String as BunString, StringView, strings};
use bun_options_types::LoaderExt as _;
use bun_options_types::schema::api;
use bun_resolver::Resolver;
use bun_resolver::find_package_json::{PackageScope, PackageScopeError};
use bun_resolver::package_json::{Package, has_encoded_separator};
use bun_url::whatwg as url;

// `bun.schema.api.Loader` — bindgen-emitted schema enum.
// Mirrored as a transparent `u8` because the schema enum is *open*
// and the FFI caller may hand us discriminants outside
// the closed Rust `api::Loader` set; transmuting an unknown tag would be UB.
#[repr(transparent)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub(crate) struct ApiLoader(pub u8);
impl ApiLoader {
    /// `_none = 254`.
    const NONE: Self = Self(api::Loader::_none as u8);

    /// Reconstruct the closed schema enum. Only valid when `self != NONE` is
    /// already established and the C++ caller honoured the `BunLoaderType`
    /// contract (headers-handwritten.h keeps the discriminants in sync).
    fn to_schema(self) -> api::Loader {
        debug_assert_ne!(self, Self::NONE);
        // C++ caller passes a valid `BunLoaderType` discriminant per
        // headers-handwritten.h; `from_raw` maps unknowns to `_none`.
        api::Loader::from_raw(self.0)
    }
}

// The C++ caller (NodeModuleModule.cpp
// `jsFunctionFindPath`) does the CallFrame → (BunString, JSArray*) extraction itself and
// invokes this with the coerced args directly — there is no CallFrame here.
#[unsafe(no_mangle)]
extern "C" fn NodeModuleModule__findPath(
    global: &JSGlobalObject,
    request_bun_str: &BunString,
    paths_maybe: Option<&JSArray>,
) -> JSValue {
    jsc::host_fn::to_js_host_call(global, || find_path(global, request_bun_str, paths_maybe))
}

// https://github.com/nodejs/node/blob/40ef9d541ed79470977f90eb445c291b95ab75a0/lib/internal/modules/cjs/loader.js#L666
fn find_path(
    global: &JSGlobalObject,
    request_bun_str: &BunString,
    paths_maybe: Option<&JSArray>,
) -> JsResult<JSValue> {
    let request_slice = request_bun_str.to_utf8();
    let request = request_slice.slice();

    let absolute_request = bun_paths::is_absolute(request);
    if !absolute_request && paths_maybe.is_none() {
        return Ok(JSValue::FALSE);
    }

    // for each path
    let found = if let Some(paths) = paths_maybe {
        'found: {
            let mut iter = paths.iterator(global)?;
            while let Some(path) = iter.next()? {
                let cur_path = BunString::from_js(path, global)?;

                if let Some(found) = find_path_inner(request_bun_str, &cur_path, global)? {
                    break 'found Some(found);
                }
            }

            break 'found None;
        }
    } else {
        find_path_inner(request_bun_str, &BunString::EMPTY, global)?
    };

    if let Some(str) = found {
        return str.into_js(global);
    }

    Ok(JSValue::FALSE)
}

fn find_path_inner(
    request: &BunString,
    cur_path: &BunString,
    global: &JSGlobalObject,
) -> JsResult<Option<BunString>> {
    Ok(VirtualMachine::resolve_maybe_needs_trailing_slash::<true>(
        global,
        request,
        cur_path,
        None,
        crate::virtual_machine::ResolveMode::RequireResolve,
    )?
    .ok())
}

pub(crate) fn stat(path: &[u8]) -> i32 {
    // Node passes the path to `uv_fs_stat` as a C string, which ends at the first NUL.
    let path = bun_core::slice_to_nul(path);
    // PERF: `exists_at_type`
    // takes a `&ZStr`, so we copy into a NUL-terminated heap buffer here.
    let zpath = bun_core::ZBox::from_bytes(path);
    match bun_sys::exists_at_type(bun_sys::Fd::cwd(), &zpath) {
        Ok(bun_sys::ExistsAtType::File) => 0, // Returns 0 for files.
        Ok(bun_sys::ExistsAtType::Directory) => 1, // Returns 1 for directories.
        Err(_) => -1, // Returns a negative integer for any other kind of strings.
    }
}

// ──────────────────────────────────────────────────────────────────────────
// module.findPackageJSON()
// ──────────────────────────────────────────────────────────────────────────

/// `module.findPackageJSON(specifier[, base])`, in the steps and with the errors of Node.js v26.12.1:
/// https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/package_json_reader.js#L353-L396
///
/// Node.js reads a `package.json` once and keeps what it found for the life of its realm. Here
/// a `package.json` is kept by the directory cache of the resolver, which has it as `import`
/// read it. What the cache has not read is asked of the file system on every call: whether
/// `node_modules/<name>` is a directory, whether a path leads to a file, where the links of a
/// file lead, and whether a directory has a `package.json`.
pub(crate) fn find_package_json<'a>(
    cx: &mut JsScope<'a>,
    args: &'a [JsLocal<'a>],
) -> JsResult<BunString> {
    let global = cx.global();
    let Some(specifier_value) = args.first().map(|specifier| specifier.to_js()) else {
        return Err(global
            .err(
                jsc::ErrorCode::ERR_MISSING_ARGS,
                format_args!("The \"specifier\" argument must be specified"),
            )
            .throw());
    };
    let base_value = args.get(1).map_or(JSValue::UNDEFINED, |base| base.to_js());

    // `${specifier}`. Node.js reports a value without a string as one of the wrong type.
    let specifier = match specifier_value.to_bun_string(global) {
        Ok(specifier) => specifier,
        Err(jsc::JsError::Thrown) if global.clear_exception_except_termination() => {
            return Err(global.throw_invalid_argument_type_value(
                "specifier",
                "string",
                specifier_value,
            ));
        }
        Err(err) => return Err(err),
    };
    let parent = ParentUrl::from_js(global, base_value)?;
    let search = PackageJsonSearch { global, parent };

    let specifier_utf8 = specifier.to_utf8();
    // What is no path and no URL names a package.
    if !matches!(specifier_utf8.first(), None | Some(b'.' | b'/'))
        && url::Parsed::from_string(&specifier).is_none()
    {
        return search.of_package(&specifier_utf8);
    }
    let (target, scope) = search.resolve(&specifier, &specifier_utf8)?;
    search.closest_to(&target, scope)
}

/// `parentURL` of Node.js: the module that asks.
struct ParentUrl {
    /// `${parentURL}`.
    text: BunString,
    /// `None`: an object that looks like a `URL` and whose string is none.
    url: Option<url::Parsed>,
}

impl ParentUrl {
    fn parse(text: BunString) -> Self {
        let url = url::Parsed::from_string(&text);
        Self { text, url }
    }

    fn from_js(global: &JSGlobalObject, base: JSValue) -> JsResult<Self> {
        // `base = 'data:'`: without a `base`, only a `file:` URL is found.
        if base.is_undefined() {
            return Ok(Self::parse(BunString::static_("data:")));
        }
        if is_url(global, base)? {
            return Ok(Self::parse(base.to_bun_string(global)?));
        }
        // validateString(base, 'base')
        if !base.is_string_literal() {
            return Err(global.throw_invalid_argument_type_value("base", "string", base));
        }
        let text = base.to_bun_string(global)?;
        let path = text.to_utf8();
        if !bun_paths::is_absolute(&path) {
            return match url::Parsed::from_string(&text) {
                Some(url) => Ok(Self {
                    text: url.href(),
                    url: Some(url),
                }),
                None => Err(throw_invalid_url(global, &text, None)),
            };
        }
        // pathToFileURL(base): `dir/` stays a directory, and the `\\?\` of an answer of this
        // function on Windows is no part of the URL.
        let mut resolved = bun_paths::Path::resolve(&[&path[..]]);
        resolved.strip_nt_prefix();
        resolved.add_current_drive();
        resolved.copy_trailing_sep_from(&path[..]);
        Ok(Self::parse(bun_url::file_url_from_string(
            &StringView::borrow_utf8(&resolved),
        )))
    }

    /// Throws what `new URL(base)` does for a string that is no URL.
    fn url(&self, global: &JSGlobalObject) -> JsResult<&url::Parsed> {
        match &self.url {
            Some(url) => Ok(url),
            None => Err(throw_invalid_url(global, &self.text, None)),
        }
    }

    /// `fileURLToPath(base)`, which Node.js puts into its messages and which throws for what is no file.
    fn path(&self, global: &JSGlobalObject) -> JsResult<BunString> {
        let url = self.url(global)?;
        file_url_to_path(url).map_err(|err| err.throw(global, url))
    }

    /// The same where Node.js falls back to `base` itself.
    fn path_or_text(&self) -> BunString {
        match &self.url {
            Some(url) => file_url_to_path(url).unwrap_or_else(|_| self.text.clone()),
            None => self.text.clone(),
        }
    }
}

/// `isURL()` of Node.js: what has the properties of a `URL`, and none that a `URL` has not.
/// https://github.com/nodejs/node/blob/v26.12.1/lib/internal/url.js#L856-L858
fn is_url(global: &JSGlobalObject, value: JSValue) -> JsResult<bool> {
    if !value.is_object() {
        return Ok(false);
    }
    let is_truthy = |name: &str| {
        Ok::<_, jsc::JsError>(value.get(global, name)?.is_some_and(JSValue::to_boolean))
    };
    Ok(is_truthy("href")?
        && is_truthy("protocol")?
        && value.get(global, "auth")?.is_none()
        && value.get(global, "path")?.is_none())
}

struct PackageJsonSearch<'a> {
    global: &'a JSGlobalObject,
    parent: ParentUrl,
}

impl PackageJsonSearch<'_> {
    /// `getPackageJSONURL()`: the `package.json` of the package that a bare specifier names.
    /// https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/package_json_reader.js#L300-L344
    fn of_package(&self, specifier: &[u8]) -> JsResult<BunString> {
        let global = self.global;
        // parsePackageName()
        // https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/package_json_reader.js#L266-L298
        let Some(name) = Package::parse_valid_name(specifier) else {
            let importer = self.parent.path(global)?;
            return Err(global
                .err(
                    jsc::ErrorCode::ERR_INVALID_MODULE_SPECIFIER,
                    format_args!(
                        "Invalid module \"{}\" is not a valid package name imported from {importer}",
                        BStr::new(specifier),
                    ),
                )
                .throw());
        };

        // A package that has "exports" answers for its own name.
        if let Some(scope) = self.package_scope_of_parent()?
            && scope.manifest.is_self_reference(name)
        {
            return Ok(package_json_in(&scope.dir));
        }

        // Node.js walks up with URLs, and a name is read as a part of one: `#` and `?` end the
        // path. It asks for each `node_modules/<name>` anew on every call, so that a package
        // that was installed or removed since the last call is seen.
        let base = self.parent.url(global)?;
        let first = [b"./node_modules/", name, b"/package.json"].concat();
        let next = [
            if name.first() == Some(&b'@') {
                &b"../"[..]
            } else {
                b""
            },
            b"../../../node_modules/",
            name,
            b"/package.json",
        ]
        .concat();
        let mut candidate = self.join(&first, base)?;
        let mut path = self.file_url_to_path(&candidate)?;
        loop {
            let utf8 = path.to_utf8();
            // `packageJSONPath.slice(0, -13)`: without `/package.json`, if that is how it ends.
            if stat(&without_last_utf16_units(&utf8, b"/package.json".len())) == 1 {
                drop(utf8);
                return Ok(path);
            }
            let len = utf8.len();
            drop(utf8);
            candidate = self.join(&next, &candidate)?;
            path = self.file_url_to_path(&candidate)?;
            // At the root, `..` leads nowhere else.
            if path.to_utf8().len() == len {
                break;
            }
        }
        Err(self.throw_package_not_found(name, &self.parent.path(global)?.to_utf8()))
    }

    /// `getPackageScopeConfig(base)`: the closest `package.json` at or above the module that asks.
    /// https://github.com/nodejs/node/blob/v26.12.1/src/node_modules.cc#L465-L551
    fn package_scope_of_parent(&self) -> JsResult<Option<PackageScope>> {
        let global = self.global;
        let base = self.parent.url(global)?;
        let reference = StringView::static_("./package.json");
        let Some(package_json) = url::Parsed::from_string_with_base(&reference, Some(base)) else {
            return Err(throw_invalid_url(
                global,
                &reference,
                Some(&self.parent.text),
            ));
        };
        if package_json
            .pathname()
            .to_utf8()
            .ends_with(b"/node_modules/package.json")
        {
            return Ok(None);
        }
        let path = match file_url_to_path(&package_json) {
            Ok(path) => path.to_utf8().to_vec(),
            // Node.js decodes this path in C++, which takes what is no escape as it is and makes
            // no string of the bytes. Its `URIError` is for the next step of the caller.
            Err(FileUrlError::Malformed) => decode_leniently(&package_json.pathname().to_utf8()),
            Err(_) => return Err(throw_invalid_url(global, &self.parent.text, None)),
        };
        self.package_scope(bun_paths::dirname(&path).unwrap_or(&path), true)
    }

    /// The closest `package.json` at or above `dir`. One that the file system does not give, and
    /// one that the resolver reads no manifest from, is an error, as it is in Node.js. A manifest
    /// that only Node.js refuses is not.
    /// https://github.com/nodejs/node/blob/v26.12.1/src/node_modules.cc#L230-L283
    fn package_scope(&self, dir: &[u8], tries_root: bool) -> JsResult<Option<PackageScope>> {
        let global = self.global;
        match self.with_resolver(|resolver| resolver.package_scope(dir, tries_root)) {
            Ok(scope) => Ok(scope),
            Err(PackageScopeError::Invalid { package_json }) => Err(global
                .err(
                    jsc::ErrorCode::ERR_INVALID_PACKAGE_CONFIG,
                    format_args!(
                        "Invalid package config {}.",
                        to_namespaced_path(&package_json)
                    ),
                )
                .throw()),
            Err(PackageScopeError::Unreadable {
                package_json,
                error,
            }) => Err(global
                .err(
                    jsc::ErrorCode::ERR_INVALID_PACKAGE_CONFIG,
                    format_args!(
                        "Cannot read package config {}: {}.",
                        to_namespaced_path(&package_json),
                        error
                            .uv_code_label()
                            .map_or("unknown error", |(_, label)| label),
                    ),
                )
                .throw()),
        }
    }

    /// The resolver reports a `package.json` that does not parse to its log, which is the VM's.
    /// What it says during `ask` is dropped.
    fn with_resolver<R>(&self, ask: impl FnOnce(&mut Resolver<'static>) -> R) -> R {
        let unread_log = bun_ast::Log::default();
        // SAFETY: the guard restores the previous `log` field before `unread_log` is dropped.
        let log = unsafe { bun_ptr::detach_lifetime_ref(&unread_log) };
        self.global.bun_vm().transpiler.with_mut(|transpiler| {
            let mut resolver =
                bun_core::scoped::SetForScope::new(&mut transpiler.resolver, |it| &mut it.log, log);
            ask(&mut resolver)
        })
    }

    /// `defaultResolve()` of the ES module loader, as far as a path or a URL goes: the path of
    /// the target, which has to exist. A file is followed through symbolic links. With it comes
    /// the package scope of a file whose format Node.js reads from there.
    /// https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/esm/resolve.js#L928-L999
    fn resolve(
        &self,
        specifier: &BunString,
        specifier_utf8: &[u8],
    ) -> JsResult<(bun_paths::Path, Option<Option<PackageScope>>)> {
        let global = self.global;
        let parent = &self.parent;
        let is_path = is_relative_or_absolute_path(specifier_utf8);
        let parsed = if is_path {
            parent
                .url
                .as_ref()
                .and_then(|base| url::Parsed::from_string_with_base(specifier, Some(base)))
        } else {
            url::Parsed::from_string(specifier)
        };

        // moduleResolve()
        // https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/esm/resolve.js#L812-L847
        let resolved = match parsed {
            Some(resolved) => resolved,
            None if is_path => {
                return Err(self.throw_unsupported_resolve_request(
                    specifier,
                    specifier_utf8,
                    Some(&parent.text),
                ));
            }
            // `""`, and `.hidden`: what starts with a dot and is no relative path.
            None => {
                let parent_text = parent.text.to_utf8();
                if parent_text.starts_with(b"data:") {
                    return Err(self.throw_unsupported_resolve_request(
                        specifier,
                        specifier_utf8,
                        None,
                    ));
                }
                // packageResolve(): a package of that name, which only `""` can be. Node.js then
                // looks for its `index.js`, which is not done here: the package is `node_modules`.
                // https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/esm/resolve.js#L729-L767
                let package_json = self.of_package(specifier_utf8)?;
                let package_json = package_json.to_utf8();
                let entry = bun_paths::Path::resolve(&[
                    bun_paths::dirname(&package_json).unwrap_or(&package_json),
                    b"index.js",
                ]);
                return Err(self.throw_package_not_found(&entry, &parent.path(global)?.to_utf8()));
            }
        };
        // `fileURLToPath()` of the answer throws for these. A `data:` and a `node:` URL are
        // answers to Node.js before it looks at `base`.
        if !resolved.protocol().eq_ascii(b"file") {
            // For a `node:` URL the answer of Node.js is the specifier as it was given, and a
            // path alone is no URL.
            if is_path && resolved.protocol().eq_ascii(b"node") {
                return Err(throw_invalid_url(global, specifier, None));
            }
            return Err(FileUrlError::NotAFile.throw(global, &resolved));
        }

        // finalizeResolution()
        // https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/esm/resolve.js#L195-L259
        let pathname = resolved.pathname().to_utf8();
        if has_encoded_separator(&pathname) {
            return Err(global
                .err(
                    jsc::ErrorCode::ERR_INVALID_MODULE_SPECIFIER,
                    format_args!(
                        "Invalid module \"{}\" must not include encoded \"/\" or \"\\\" characters imported from {}",
                        BStr::new(&pathname),
                        parent.path_or_text(),
                    ),
                )
                .throw());
        }
        let href = resolved.href();
        let path_string = match file_url_to_path(&resolved) {
            Ok(path) => path,
            Err(err) => {
                let error = err.to_js(global, &resolved)?;
                error.put(global, b"input".as_slice(), href.to_js(global)?);
                error.put(global, b"module".as_slice(), parent.text.to_js(global)?);
                return Err(global.throw_value(error));
            }
        };
        let path = path_string.to_utf8();
        // `internalModuleStat(path.endsWith('/') ? path.slice(-1) : path)`: Node.js asks about
        // `/` for a path that ends in one, so `missing/` is a directory too.
        let kind = if path.ends_with(b"/") { 1 } else { stat(&path) };
        match kind {
            // A directory is no module to Node.js, and the error for it says where it is.
            1 => return Ok((bun_paths::Path::from(&path[..]), None)),
            0 => {}
            _ => {
                let error = global
                    .err(
                        jsc::ErrorCode::ERR_MODULE_NOT_FOUND,
                        format_args!(
                            "Cannot find module '{}' imported from {}",
                            BStr::new(&path[..]),
                            parent.path_or_text(),
                        ),
                    )
                    .to_js();
                error.put(global, b"url".as_slice(), href.to_js(global)?);
                return Err(global.throw_value(error));
            }
        }

        // `--preserve-symlinks`: the file is where its path says.
        let real = if self.with_resolver(|resolver| resolver.opts.preserve_symlinks) {
            bun_paths::Path::from(&path[..])
        } else {
            // The question above ended at a NUL, and `fs.realpathSync()` of Node.js takes none.
            if strings::contains_char(&path, 0) {
                let received =
                    JSGlobalObject::inspect_for_error_message(global, path_string.to_js(global)?)?;
                // `ERR_INVALID_ARG_VALUE` of Node.js shows 128 characters of the value.
                let (shown, rest) = if received.length() > 128 {
                    (received.substring_with_len(0, 128), "...")
                } else {
                    (received.substring(0), "")
                };
                return Err(global
                    .err(
                        jsc::ErrorCode::ERR_INVALID_ARG_VALUE,
                        format_args!(
                            "The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received {shown}{rest}"
                        ),
                    )
                    .throw());
            }
            self.real_path(&path)?
        };
        // Node.js reads the package scope of a module to know its format, and a `package.json`
        // in the root directory is only looked at here.
        // https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/esm/get_format.js#L171-L244
        let scope = if matches!(bun_paths::extension(&real), b"" | b".js" | b".ts") {
            Some(self.package_scope(bun_paths::dirname(&real).unwrap_or(&real), true)?)
        } else {
            None
        };
        Ok((real, scope))
    }

    /// `fs.realpathSync()` of a file that exists. The directory cache of the resolver has links
    /// too, as they were when it listed their directory, which can be before a link was made.
    fn real_path(&self, path: &[u8]) -> JsResult<bun_paths::Path> {
        let path = bun_paths::Path::from(path);
        let mut buffer = bun_paths::path_buffer_pool::get();
        // The kernel walks the path once for a descriptor and names the file that it reached.
        // `realpath()` reads each part of the path as a link. It is the answer where `/proc` is
        // not there, and for a file that has no path or has lost it.
        #[cfg(any(target_os = "linux", target_os = "android"))]
        if let Ok(file) = bun_sys::open(&path, bun_sys::O::PATH | bun_sys::O::CLOEXEC, 0)
            .map(bun_sys::CloseOnDrop::new)
            && let Ok(real) = bun_sys::get_fd_path(file.fd(), &mut buffer)
            && real.starts_with(b"/")
            && !real.ends_with(b" (deleted)")
        {
            return Ok(bun_paths::Path::from(&*real));
        }
        match bun_sys::realpath(&path, &mut buffer) {
            Ok(real) => Ok(bun_paths::Path::from(real)),
            // Node.js follows the links itself, and the error that it reports is of `lstat`.
            Err(err) => Err(self.global.throw_value(
                err.with_path_and_syscall(&path, bun_sys::Tag::lstat)
                    .to_js(self.global),
            )),
        }
    }

    /// `getNearestParentPackageJSON()`: the closest `package.json` above `path`, or at it if it
    /// ends in a separator. The root directory is not asked.
    /// https://github.com/nodejs/node/blob/v26.12.1/src/node_modules.cc#L366-L406
    ///
    /// `scope`: the package scope of `path`, if [`Self::resolve`] has looked for it. It is the
    /// same search, which also asks the root directory.
    fn closest_to(&self, path: &[u8], scope: Option<Option<PackageScope>>) -> JsResult<BunString> {
        let scope = match scope {
            Some(scope) => scope.filter(|scope| &scope.dir[..] != bun_paths::root(&scope.dir[..])),
            None => {
                let dir = match path.last() {
                    Some(&last) if bun_paths::is_sep(last) => path,
                    _ => bun_paths::dirname(path).unwrap_or(path),
                };
                self.package_scope(dir, false)?
            }
        };
        Ok(match scope {
            Some(scope) => package_json_in(&scope.dir),
            // The documentation of Node.js says `undefined`. Node.js answers the path that it
            // looked above:
            // https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/package_json_reader.js#L213-L216
            None => BunString::clone_utf8(path),
        })
    }

    /// `new URL(reference, base)`.
    fn join(&self, reference: &[u8], base: &url::URL) -> JsResult<url::Parsed> {
        let reference = StringView::borrow_utf8(reference);
        url::Parsed::from_string_with_base(&reference, Some(base))
            .ok_or_else(|| throw_invalid_url(self.global, &reference, Some(&base.href())))
    }

    fn file_url_to_path(&self, url: &url::URL) -> JsResult<BunString> {
        file_url_to_path(url).map_err(|err| err.throw(self.global, url))
    }

    fn throw_package_not_found(&self, package: &[u8], importer: &[u8]) -> jsc::JsError {
        self.global
            .err(
                jsc::ErrorCode::ERR_MODULE_NOT_FOUND,
                format_args!(
                    "Cannot find package '{}' imported from {}",
                    BStr::new(package),
                    BStr::new(importer)
                ),
            )
            .throw()
    }

    /// `base`: of the `URL` that `new URL(specifier, base)` did not make. Without one,
    /// `specifier` alone is no URL.
    fn throw_unsupported_resolve_request(
        &self,
        specifier: &BunString,
        specifier_utf8: &[u8],
        base: Option<&BunString>,
    ) -> jsc::JsError {
        let global = self.global;
        let error = global
            .err(
                jsc::ErrorCode::ERR_UNSUPPORTED_RESOLVE_REQUEST,
                format_args!(
                    "Failed to resolve module specifier \"{}\" from \"{}\": Invalid relative URL or base scheme is not hierarchical.",
                    BStr::new(specifier_utf8),
                    self.parent.text,
                ),
            )
            .to_js();
        match invalid_url(global, specifier, base) {
            Ok(cause) => error.put(global, b"cause".as_slice(), cause),
            Err(err) => return err,
        }
        global.throw_value(error)
    }
}

/// `shouldBeTreatedAsRelativeOrAbsolutePath()`: `/x`, `.`, `..`, `./x` and `../x`.
/// https://github.com/nodejs/node/blob/v26.12.1/lib/internal/modules/esm/resolve.js#L783-L802
fn is_relative_or_absolute_path(specifier: &[u8]) -> bool {
    matches!(
        specifier,
        [b'/', ..] | [b'.'] | [b'.', b'/', ..] | [b'.', b'.'] | [b'.', b'.', b'/', ..]
    )
}

/// `ada::unicode::percent_decode()`, which `FileURLToPath()` of Node.js in C++ decodes a path
/// with: a `%` without two hex digits stays, and the bytes need not be UTF-8.
/// https://github.com/nodejs/node/blob/v26.12.1/src/node_url.cc#L750-L766
fn decode_leniently(pathname: &[u8]) -> Vec<u8> {
    let mut decoded = Vec::with_capacity(pathname.len());
    let mut rest = pathname;
    while let Some(percent) = strings::index_of_char_usize(rest, b'%') {
        decoded.extend_from_slice(&rest[..percent]);
        rest = &rest[percent..];
        let byte = match rest {
            [_, high, low, ..] => char::from(*high)
                .to_digit(16)
                .zip(char::from(*low).to_digit(16))
                .map(|(high, low)| (high * 16 + low) as u8),
            _ => None,
        };
        match byte {
            Some(byte) => {
                decoded.push(byte);
                rest = &rest[3..];
            }
            None => {
                decoded.push(b'%');
                rest = &rest[1..];
            }
        }
    }
    decoded.extend_from_slice(rest);
    decoded
}

/// `path.slice(0, -count)` of JavaScript, which counts UTF-16 code units. Where that leaves the
/// first half of a surrogate pair, the file system of Node.js is asked with U+FFFD in its place.
fn without_last_utf16_units(path: &[u8], count: usize) -> Cow<'_, [u8]> {
    let mut end = path.len();
    let mut left = count;
    while left > 0 && end > 0 {
        end -= 1;
        // A continuation byte belongs to the character that its lead byte counts for.
        if path[end] & 0xC0 == 0x80 {
            continue;
        }
        // Four bytes are a surrogate pair.
        if path[end] >= 0xF0 {
            if left == 1 {
                return Cow::Owned([&path[..end], "\u{FFFD}".as_bytes()].concat());
            }
            left -= 2;
        } else {
            left -= 1;
        }
    }
    Cow::Borrowed(&path[..end])
}

/// `<dir>/package.json`, as Node.js names a `package.json` that it has read.
fn package_json_in(dir: &[u8]) -> BunString {
    to_namespaced_path(&bun_paths::Path::from_parts(&[dir, b"package.json"]))
}

/// `ToNamespacedPath()`: on Windows a path with a drive or a share gets the prefix `\\?\`.
/// https://github.com/nodejs/node/blob/v26.12.1/src/path.cc#L282-L327
fn to_namespaced_path(path: &[u8]) -> BunString {
    #[cfg(windows)]
    match *path {
        [b'\\', b'\\', third, ..] if third != b'?' && third != b'.' => {
            return BunString::clone_utf8(&[b"\\\\?\\UNC\\", &path[2..]].concat());
        }
        [drive, b':', b'\\', ..] if drive.is_ascii_alphabetic() => {
            return BunString::clone_utf8(&[b"\\\\?\\", path].concat());
        }
        _ => {}
    }
    BunString::clone_utf8(path)
}

/// Why `fileURLToPath()` of Node.js throws.
/// https://github.com/nodejs/node/blob/v26.12.1/lib/internal/url.js#L1506-L1665
enum FileUrlError {
    NotAFile,
    #[cfg(not(windows))]
    Host,
    EncodedSeparator,
    /// `decodeURIComponent()` takes no `%` without two hex digits, and no bytes that are not
    /// UTF-8.
    Malformed,
    #[cfg(windows)]
    NotAbsolute,
}

impl FileUrlError {
    /// `url`: what was no path.
    fn to_js(&self, global: &JSGlobalObject, url: &url::URL) -> JsResult<JSValue> {
        let (code, message) = match self {
            Self::NotAFile => (
                jsc::ErrorCode::ERR_INVALID_URL_SCHEME,
                "The URL must be of scheme file",
            ),
            #[cfg(not(windows))]
            Self::Host => {
                return Ok(global
                    .err(
                        jsc::ErrorCode::ERR_INVALID_FILE_URL_HOST,
                        format_args!(
                            "File URL host must be \"localhost\" or empty on {}",
                            bun_core::Global::os_name
                        ),
                    )
                    .to_js());
            }
            Self::EncodedSeparator => (
                jsc::ErrorCode::ERR_INVALID_FILE_URL_PATH,
                if cfg!(windows) {
                    "File URL path must not include encoded \\ or / characters"
                } else {
                    "File URL path must not include encoded / characters"
                },
            ),
            // The error of the engine of Node.js, which has no `code`.
            Self::Malformed => {
                return Ok(global.create_uri_error_instance(format_args!("URI malformed")));
            }
            #[cfg(windows)]
            Self::NotAbsolute => (
                jsc::ErrorCode::ERR_INVALID_FILE_URL_PATH,
                "File URL path must be absolute",
            ),
        };
        let error = global.err(code, format_args!("{message}")).to_js();
        // `ERR_INVALID_FILE_URL_PATH` of Node.js has the `URL` as its `input`.
        if code == jsc::ErrorCode::ERR_INVALID_FILE_URL_PATH {
            let heap = crate::bindgen::JsHeap::from_global(global);
            let input = crate::webcore::DOMURL::create(heap, url.href())
                .map_err(|error| error.into_js_error(global))?;
            error.put(global, b"input".as_slice(), input.to_js());
        }
        Ok(error)
    }

    fn throw(&self, global: &JSGlobalObject, url: &url::URL) -> jsc::JsError {
        match self.to_js(global, url) {
            Ok(error) => global.throw_value(error),
            Err(err) => err,
        }
    }
}

/// `fileURLToPath()` of Node.js. The checks are its own, and the path is WebKit's.
fn file_url_to_path(url: &url::URL) -> Result<BunString, FileUrlError> {
    if !url.protocol().eq_ascii(b"file") {
        return Err(FileUrlError::NotAFile);
    }
    #[cfg(not(windows))]
    {
        let host = url.host();
        if !host.is_empty() && !host.eq_ascii(b"localhost") {
            return Err(FileUrlError::Host);
        }
    }
    let pathname = url.pathname().to_utf8();
    if bun_url::file_url_path_has_encoded_separator(&pathname) {
        return Err(FileUrlError::EncodedSeparator);
    }
    let mut rest = &pathname[..];
    while let Some(percent) = strings::index_of_char_usize(rest, b'%') {
        rest = &rest[percent + 1..];
        if !matches!(rest, [a, b, ..] if a.is_ascii_hexdigit() && b.is_ascii_hexdigit()) {
            return Err(FileUrlError::Malformed);
        }
    }
    let path = bun_url::path_from_file_url(&url.href());
    // WebKit gives no path for escapes that are not UTF-8.
    if path.is_empty() {
        return Err(FileUrlError::Malformed);
    }
    #[cfg(windows)]
    if !bun_paths::is_absolute(&path.to_utf8()) {
        return Err(FileUrlError::NotAbsolute);
    }
    Ok(path)
}

/// `new ERR_INVALID_URL(input, base)`
fn invalid_url(
    global: &JSGlobalObject,
    input: &BunString,
    base: Option<&BunString>,
) -> JsResult<JSValue> {
    let error = global
        .err(jsc::ErrorCode::ERR_INVALID_URL, format_args!("Invalid URL"))
        .to_js();
    error.put(global, b"input".as_slice(), input.to_js(global)?);
    if let Some(base) = base {
        error.put(global, b"base".as_slice(), base.to_js(global)?);
    }
    Ok(error)
}

fn throw_invalid_url(
    global: &JSGlobalObject,
    input: &BunString,
    base: Option<&BunString>,
) -> jsc::JsError {
    match invalid_url(global, input, base) {
        Ok(error) => global.throw_value(error),
        Err(err) => err,
    }
}

pub enum CustomLoader {
    Loader(Loader),
    Custom(Strong),
}

impl Default for CustomLoader {
    /// Placeholder for `StringArrayHashMap::get_or_put` — overwritten
    /// immediately when `!found_existing`.
    fn default() -> Self {
        CustomLoader::Loader(Loader::default())
    }
}

fn on_require_extension_modify(
    global: &JSGlobalObject,
    str: &[u8],
    loader: ApiLoader,
    value: JSValue,
) -> Result<(), bun_alloc::AllocError> {
    let vm = global.bun_vm();
    let is_built_in = DEFAULT_LOADERS.get(str).is_some();

    vm.commonjs_custom_extensions.with_mut(|extensions| {
        let gop = extensions.get_or_put(str)?;
        if !gop.found_existing {
            // The map boxed the key on insert.
            if is_built_in {
                vm.has_mutated_built_in_extensions.update(|n| n + 1);
            }

            *gop.value_ptr = if loader != ApiLoader::NONE {
                CustomLoader::Loader(Loader::from_api(loader.to_schema()))
            } else {
                CustomLoader::Custom(Strong::create(value, global))
            };
        } else if loader != ApiLoader::NONE {
            // Replacing with a built-in loader: drop any held Strong via assignment.
            *gop.value_ptr = CustomLoader::Loader(Loader::from_api(loader.to_schema()));
        } else {
            match gop.value_ptr {
                CustomLoader::Loader(_) => {
                    *gop.value_ptr = CustomLoader::Custom(Strong::create(value, global));
                }
                CustomLoader::Custom(strong) => strong.set(global, value),
            }
        }
        Ok::<_, bun_alloc::AllocError>(())
    })?;

    tell_resolver_the_extensions(vm);
    Ok(())
}

fn on_require_extension_modify_non_function(
    global: &JSGlobalObject,
    str: &[u8],
) -> Result<(), bun_alloc::AllocError> {
    let vm = global.bun_vm();
    let is_built_in = DEFAULT_LOADERS.get(str).is_some();

    if let Some(prev) = (vm.commonjs_custom_extensions).with_mut(|it| it.fetch_swap_remove(str)) {
        // `prev.key: Box<[u8]>` — freed on drop.
        if is_built_in {
            vm.has_mutated_built_in_extensions.update(|n| n - 1);
        }
        // `prev.value` drops here, releasing any held `Strong`.
        drop(prev);
    }

    tell_resolver_the_extensions(vm);
    Ok(())
}

fn tell_resolver_the_extensions(vm: &VirtualMachine) {
    let extensions = vm.commonjs_custom_extensions.get().keys().into();
    (vm.transpiler).with_mut(|t| t.resolver.opts.extra_cjs_extensions = extensions);
}

pub fn find_longest_registered_extension<'a>(
    vm: &'a VirtualMachine,
    filename: &[u8],
) -> Option<&'a CustomLoader> {
    let basename = bun_paths::basename(filename);
    let mut next: usize = 0;
    while let Some(i) = strings::index_of_char_pos(basename, b'.', next) {
        next = i + 1;
        if i == 0 {
            continue;
        }
        let ext = &basename[i..];
        if let Some(value) = vm.commonjs_custom_extensions.get().get(ext) {
            return Some(value);
        }
    }
    None
}

#[unsafe(no_mangle)]
extern "C" fn NodeModuleModule__onRequireExtensionModify(
    global: &JSGlobalObject,
    str: &BunString,
    loader: ApiLoader,
    value: JSValue,
) {
    let str_slice = str.to_utf8();
    if on_require_extension_modify(global, str_slice.slice(), loader, value).is_err() {
        bun_core::out_of_memory();
    }
}

#[unsafe(no_mangle)]
extern "C" fn NodeModuleModule__onRequireExtensionModifyNonFunction(
    global: &JSGlobalObject,
    str: &BunString,
) {
    let str_slice = str.to_utf8();
    if on_require_extension_modify_non_function(global, str_slice.slice()).is_err() {
        bun_core::out_of_memory();
    }
}
