//! `bun pm login` and `bun pm logout`: npm's web login (https://github.com/npm/npm-profile/blob/main/lib/index.js), with the token kept in the user's own `.npmrc`.

use std::io::Write as _;
use std::time::Duration;

use bun_alloc::AllocError;
use bun_core::fmt as bun_fmt;
use bun_core::{Global, MutableString, Output, strings};
use bun_http as http;
use bun_install::{Npm, PackageManager};
use bun_parsers::json;
use bun_paths::Path;
use bun_sys::{self, Fd, File, O};
use bun_url::URL;

use crate::cli::cli_dupe;
use crate::cli::publish_command::WebLogin;

pub(crate) fn login(manager: &PackageManager, scope: Option<&[u8]>) -> crate::Result<()> {
    let registry_url = manager.scope_for_login(scope).url.url();
    let key = bun_ini::RegistryKey::from_parsed(&registry_url);
    let Some(npmrc_path) = manager.user_npmrc_path() else {
        Output::err_generic("there is no home directory to save the token in", ());
        bun_core::note!("set <b>NPM_CONFIG_USERCONFIG<r> to the path of the .npmrc to use");
        Global::exit(1);
    };

    // Read first: a file that cannot be read ends the login before the registry issues a token.
    let npmrc = UserNpmrc::read(npmrc_path);

    let token = web_login(manager, &registry_url, key.key())?;

    let mut added = vec![[b"//".as_slice(), key.key(), b":_authToken=", &token].concat()];
    if let Some(scope) = scope {
        added.push([b"@".as_slice(), scope, b":registry=", registry_url.href].concat());
    }
    let added: Vec<&[u8]> = added.iter().map(Vec::as_slice).collect();
    let lines = bun_ini::LoginLines {
        key: key.key(),
        scope,
    };
    npmrc.replace(manager, &lines, &added)?;

    let registry = bun_fmt::escape_control_chars(registry_url.href);
    match scope {
        Some(scope) => Output::println(format_args!(
            "Logged in to scope @{} on {registry}.",
            bstr::BStr::new(scope),
        )),
        None => Output::println(format_args!("Logged in on {registry}.")),
    }
    Output::flush();
    Ok(())
}

pub(crate) fn logout(manager: &PackageManager, scope: Option<&[u8]>) -> crate::Result<()> {
    let registry_url = manager.scope_for_login(scope).url.url();
    let npmrc = manager.user_npmrc_path().map(UserNpmrc::read);
    let login = match &npmrc {
        Some(npmrc) => Npm::Registry::npmrc_login(&npmrc.text, &registry_url, manager.env_mut())?,
        None => None,
    };
    let (Some(npmrc), Some(login)) = (npmrc, login) else {
        Output::err_generic(
            "not logged in to {}, so can't log out",
            (bstr::BStr::new(registry_url.href),),
        );
        Global::exit(1);
    };

    if !login.token.is_empty() {
        revoke(manager, &registry_url, &login.token)?;
    }
    let lines = bun_ini::LoginLines {
        key: &login.key,
        scope,
    };
    npmrc.replace(manager, &lines, &[])?;

    Output::println(format_args!(
        "Logged out of {}.",
        bun_fmt::escape_control_chars(registry_url.href),
    ));
    Output::flush();
    Ok(())
}

/// Logs in with the registry in the browser and returns the token that the registry issues. `key` is the registry's key in `.npmrc`.
fn web_login(
    manager: &PackageManager,
    registry_url: &URL<'_>,
    key: &[u8],
) -> Result<Box<[u8]>, AllocError> {
    let registry = bstr::BStr::new(registry_url.href);

    let mut body: Vec<u8> = Vec::new();
    let _ = write!(
        &mut body,
        "{{\"hostname\":{}}}",
        bun_fmt::format_json_string_utf8(&hostname(), Default::default()),
    );
    let mut url = strings::without_trailing_slash(registry_url.href).to_vec();
    url.extend_from_slice(b"/-/v1/login");
    let mut response = MutableString::init(1024)?;
    let res = request(
        manager,
        http::Method::POST,
        URL::parse(&url),
        &npm_headers(registry_url, b"login", None, Some(body.len()))?,
        &body,
        &mut response,
    )?
    .unwrap_or_else(|err| no_answer(err));

    let answer = response.list.as_slice();
    let urls = if res.status_code() == 200 {
        (
            json_string(answer, b"loginUrl")?,
            json_string(answer, b"doneUrl")?,
        )
    } else {
        (None, None)
    };
    let (Some(login_url), Some(done_url)) = urls else {
        if res.status_code() == 200 {
            Output::err_generic(
                "{} does not support web login: its answer to POST /-/v1/login has no loginUrl and doneUrl",
                (registry,),
            );
        } else {
            Output::err_generic(
                "{} does not support web login: it answered POST /-/v1/login with {}",
                (registry, res.status_code()),
            );
        }
        bun_core::note!(
            "put a token in .npmrc (<b>//{}:_authToken=TOKEN<r>) or in bunfig.toml instead",
            bun_fmt::escape_control_chars(key),
        );
        Global::exit(1);
    };

    let done_url = URL::parse(&done_url);
    if !WebLogin::is_on_origin(&done_url, registry_url) {
        Output::err_generic(
            "{} answered the login with a URL to poll that is not on its origin: {}",
            (registry, bun_fmt::redacted_npm_url(done_url.href)),
        );
        Global::exit(1);
    }

    let (shown_login_url, opens_in_browser) = WebLogin::shown_url(&login_url);
    Output::println(format_args!("Login at:\n{shown_login_url}"));
    if opens_in_browser && Output::is_stdin_tty() {
        Output::println(format_args!("Press ENTER to open in the browser..."));
        WebLogin::open_on_enter(cli_dupe(&login_url));
    }
    Output::flush();

    let poll_headers = npm_headers(registry_url, b"login", None, None)?;
    let token = loop {
        let res = request(
            manager,
            http::Method::GET,
            done_url.clone(),
            &poll_headers,
            b"",
            &mut response,
        )?
        .unwrap_or_else(|err| no_answer(err));
        match res.status_code() {
            202 => std::thread::sleep(WebLogin::poll_wait(&res, Duration::from_secs(1))),
            200 => break json_string(response.list.as_slice(), b"token")?,
            _ => {
                Npm::response_error::<false>(done_url.href, &res, None, &mut response)?;
            }
        }
    };
    WebLogin::finish();

    let Some(token) = token.filter(|token| !token.is_empty()) else {
        Output::err_generic("{} finished the login without a token", (registry,));
        Global::exit(1);
    };
    if !is_kept_by_npmrc(&token) {
        Output::err_generic(
            "{} sent a token that .npmrc would not read back as written, so it was not saved",
            (registry,),
        );
        Global::exit(1);
    }
    Ok(token)
}

/// Asks the registry to revoke `token`, as `npm logout` does. The logout goes on without it.
fn revoke(
    manager: &PackageManager,
    registry_url: &URL<'_>,
    token: &[u8],
) -> Result<(), AllocError> {
    let mut url = strings::without_trailing_slash(registry_url.href).to_vec();
    url.extend_from_slice(b"/-/user/token/");
    strings::percent_encode_uri_component(token, &mut url);
    let authorization = [b"Bearer ".as_slice(), token].concat();
    let mut response = MutableString::init(1024)?;
    let answer = request(
        manager,
        http::Method::DELETE,
        URL::parse(&url),
        &npm_headers(
            registry_url,
            b"logout",
            Some(authorization.as_slice()),
            None,
        )?,
        b"",
        &mut response,
    )?;

    let reason = match answer {
        Ok(res) if (200..300).contains(&res.status_code()) => return Ok(()),
        Ok(res) => format!("the registry answered {}", res.status_code()),
        Err(err) => err.name().to_owned(),
    };
    bun_core::warn!(
        "could not revoke the token on {}, which may still accept it: {}",
        bun_fmt::escape_control_chars(registry_url.href),
        reason,
    );
    Ok(())
}

/// Sends a request that the registry may get more than once. `Err` is a request that got no answer.
fn request(
    manager: &PackageManager,
    method: http::Method,
    url: URL<'_>,
    headers: &http::HeaderBuilder,
    body: &[u8],
    response: &mut MutableString,
) -> Result<Result<http::HTTPResponseMetadata, http::Error>, AllocError> {
    let req = manager.registry_request(
        method,
        url,
        headers.entries.clone()?,
        headers.content.written_slice(),
        body,
    );
    match manager.send_with_retries(req, response) {
        Ok(res) => Ok(Ok(res)),
        Err(http::Error::Alloc(err)) => Err(err),
        Err(err) => Ok(Err(err)),
    }
}

fn no_answer(err: http::Error) -> ! {
    Output::err(err, "could not send the login request to the registry", ());
    Global::crash();
}

/// The headers that the npm CLI sends with `command`, for a request to the registry's own origin.
fn npm_headers(
    registry_url: &URL<'_>,
    command: &[u8],
    authorization: Option<&[u8]>,
    json_len: Option<usize>,
) -> Result<http::HeaderBuilder, AllocError> {
    let user_agent = Npm::user_agent(false);
    let content_length = json_len.map(|json_len| json_len.to_string());

    let mut pairs: Vec<(&[u8], &[u8])> =
        vec![(b"accept", b"*/*"), (b"accept-encoding", b"gzip,deflate")];
    if let Some(authorization) = authorization {
        pairs.push((b"authorization", authorization));
    }
    if json_len.is_some() {
        pairs.push((b"content-type", b"application/json"));
    }
    pairs.push((b"npm-auth-type", b"web"));
    pairs.push((b"npm-command", command));
    pairs.push((b"user-agent", user_agent.as_bytes()));
    pairs.push((b"Connection", b"keep-alive"));
    pairs.push((b"Host", registry_url.host));
    if let Some(content_length) = &content_length {
        pairs.push((b"Content-Length", content_length.as_bytes()));
    }

    http::HeaderBuilder::from_pairs(&pairs)
}

/// The string at `key` when `body` is a JSON object that has one there.
fn json_string(body: &[u8], key: &[u8]) -> Result<Option<Box<[u8]>>, AllocError> {
    let source = bun_ast::Source::init_path_string(b"???", body);
    let log = bun_ast::Log::init();
    let bump = bun_alloc::Arena::new();
    let parsed = match json::parse_utf8(&source, &log, &bump) {
        Ok(parsed) => parsed,
        Err(bun_parsers::Error::Alloc(err)) => return Err(err),
        Err(_) => return Ok(None),
    };
    let Some(property) = parsed.as_property(key) else {
        return Ok(None);
    };
    Ok(property.expr.as_string_cloned(&bump)?.map(Box::from))
}

/// `os.hostname()`, which the npm CLI sends with a login.
fn hostname() -> Vec<u8> {
    #[cfg(unix)]
    let name = {
        let mut name = [0; 256];
        (bun_sys::posix::gethostname(&mut name).ok())
            .map(|()| bun_core::slice_to_nul(&name).to_vec())
    };
    #[cfg(windows)]
    let name = bun_sys::windows::GetHostNameW(&mut [0; 256]).map(strings::to_utf8_alloc);
    name.unwrap_or_else(|| b"unknown".to_vec())
}

/// Whether `.npmrc` gives `token` back as it is written: its reader trims a value, unquotes and unescapes it, expands `$`, and ends it at a `;` or `#`.
fn is_kept_by_npmrc(token: &[u8]) -> bool {
    token.iter().all(u8::is_ascii_graphic)
        && !strings::contains_any(token, b"\"'\\;#$")
        && !matches!(token, b"true" | b"false" | b"null")
}

/// The user's own `.npmrc`, read the way `bun_ini` reads it.
struct UserNpmrc {
    path: Path,
    /// Empty if there is no such file.
    text: Vec<u8>,
    /// The byte order mark of the file, which says what encoding it is written back in.
    bom: Option<strings::BOM>,
}

impl UserNpmrc {
    fn read(path: Path) -> UserNpmrc {
        let (text, bom) = match File::read_from(Fd::cwd(), &path) {
            Ok(bytes) => match strings::BOM::detect(&bytes) {
                Some(bom) => (bom.remove_and_convert_to_utf8_and_free(bytes), Some(bom)),
                None => (bytes, None),
            },
            Err(err) if err.get_errno() == bun_sys::E::ENOENT => (Vec::new(), None),
            Err(err) => {
                Output::err(
                    err,
                    "failed to read {s}",
                    (bstr::BStr::new(path.as_bytes()),),
                );
                Global::crash();
            }
        };
        UserNpmrc { path, text, bom }
    }

    /// Writes the file with `added` in place of `lines`. A file that this creates is for the user alone, because it holds a token.
    fn replace(
        &self,
        manager: &PackageManager,
        lines: &bun_ini::LoginLines<'_>,
        added: &[&[u8]],
    ) -> Result<(), AllocError> {
        let mut text = lines.replace(&self.text, manager.env_mut(), added)?;
        // The mark is U+FEFF in the encoding of the file. With no text after it, it is too short for `BOM::detect` to find.
        if self.bom.is_some() && !text.is_empty() {
            text.splice(0..0, "\u{feff}".bytes());
        }
        let bytes = match self.bom {
            Some(strings::BOM::Utf16Le) => {
                let utf16 = strings::to_utf16_alloc_for_real(&text, false, false);
                let units = bun_core::handle_oom(utf16);
                units.iter().flat_map(|unit| unit.to_le_bytes()).collect()
            }
            _ => text,
        };
        // The file is only cut to its new length once that is written, so that a write that fails does not leave it empty.
        let written = File::make_open(&self.path, O::WRONLY | O::CREAT, 0o600).and_then(|file| {
            file.write_all(&bytes)?;
            bun_sys::ftruncate(file.fd(), bytes.len() as i64)
        });
        if let Err(err) = written {
            Output::err(
                err,
                "failed to write {s}",
                (bstr::BStr::new(self.path.as_bytes()),),
            );
            Global::crash();
        }
        Ok(())
    }
}
