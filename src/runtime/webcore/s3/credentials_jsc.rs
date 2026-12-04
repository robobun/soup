//! `S3Credentials.getCredentialsWithOptions` — parses a JS options object into
//! `S3CredentialsWithOptions`. Lives in `runtime/webcore/s3/` because it walks
//! a `jsc.JSValue`; `s3_signing/` is JSC-free.

use core::sync::atomic::Ordering;

use bun_core::{String as BunString, Tag as BunStringTag, strings};
use bun_jsc::{
    JSGlobalObject, JSPropertyIterator, JSType, JSValue, JsResult, PropertyIteratorOptions,
    RangeErrorOptions, StringJsc as _,
};

use bun_s3_signing::{
    ACL, AmzHeaders, Metadata, MetadataError, MultiPartUploadOptions, Precondition, S3Credentials,
    S3CredentialsWithOptions, StorageClass,
};
use bun_url::URL;

/// `opts.{key}` → owned UTF-8 slice when the property is present, truthy, a
/// JS string, and non-empty. Shared ladder for the S3 option parsers
/// (`get_credentials_with_options`, `get_list_objects_options_from_js`):
///
///   get_truthy → is_string → BunString::from_js → tag ∉ {Empty,Dead} → into_utf8
///
/// `into_utf8()` moves the string's ref into the returned `Utf8Bytes` (or
/// transcodes into an owned buffer).
///
/// * `strict = true`  — non-string throws `ERR_INVALID_ARG_TYPE` keyed on `key`.
/// * `strict = false` — non-string is silently ignored.
pub(crate) fn get_truthy_string_utf8(
    opts: JSValue,
    global: &JSGlobalObject,
    key: &[u8],
    strict: bool,
) -> JsResult<Option<bun_core::Utf8Bytes<'static>>> {
    let Some(js_value) = opts.get_truthy(global, key)? else {
        return Ok(None);
    };
    if js_value.is_empty_or_undefined_or_null() {
        return Ok(None);
    }
    if !js_value.is_string() {
        if strict {
            return Err(global.throw_invalid_argument_type_value(key, b"string", js_value));
        }
        return Ok(None);
    }
    let str = BunString::from_js(js_value, global)?;
    if str.tag() == BunStringTag::Empty || str.tag() == BunStringTag::Dead {
        return Ok(None);
    }
    Ok(Some(str.into_utf8()))
}

const ACL_ONE_OF: &str = "\"private\", \"public-read\", \"public-read-write\", \"aws-exec-read\", \
\"authenticated-read\", \"bucket-owner-read\", \"bucket-owner-full-control\", \"log-delivery-write\"";

const STORAGE_CLASS_ONE_OF: &str = "\"STANDARD\", \"STANDARD_IA\", \"INTELLIGENT_TIERING\", \"EXPRESS_ONEZONE\", \
\"ONEZONE_IA\", \"GLACIER\", \"GLACIER_IR\", \"REDUCED_REDUNDANCY\", \"OUTPOSTS\", \"DEEP_ARCHIVE\", \"SNOW\"";

/// What a call does with `ifMatch` and `ifNoneMatch`. A condition is for one request, and a call whose options
/// name one does not go on without it: the request would write or delete what the condition was there to keep.
#[derive(Clone, Copy)]
pub(crate) enum Conditions {
    /// PutObject and CompleteMultipartUpload take both.
    OfAWrite,
    /// DeleteObject takes `ifMatch`.
    OfADelete,
    /// The call reads these options again for the request that it sends, and that parse decides.
    ReadLater,
    /// The call sends no request that takes a condition. The error has its name, as in `file()`.
    Refused(&'static str),
}

pub(crate) fn get_credentials_with_options(
    this: &S3Credentials,
    default_options: MultiPartUploadOptions,
    options: Option<JSValue>,
    default_acl: Option<ACL>,
    default_storage_class: Option<StorageClass>,
    default_request_payer: bool,
    default_metadata: Option<&Metadata>,
    conditions: Conditions,
    global_object: &JSGlobalObject,
) -> JsResult<S3CredentialsWithOptions> {
    bun_analytics::features::s3.fetch_add(1, Ordering::Relaxed);
    // get ENV config
    // `S3Credentials`
    // carries an intrusive ref-count and is not `Copy`; `Clone` performs a
    // deep field copy with a fresh ref-count.
    let mut new_credentials = S3CredentialsWithOptions {
        credentials: this.clone(),
        options: default_options,
        acl: default_acl,
        storage_class: default_storage_class,
        request_payer: default_request_payer,
        ..Default::default()
    };

    if let Some(opts) = options {
        if opts.is_object() {
            if let Some(utf8) = get_truthy_string_utf8(opts, global_object, b"accessKeyId", true)? {
                new_credentials.credentials.access_key_id = utf8.into_vec().into_boxed_slice();
                new_credentials.changed_credentials = true;
            }
            if let Some(utf8) =
                get_truthy_string_utf8(opts, global_object, b"secretAccessKey", true)?
            {
                new_credentials.credentials.secret_access_key = utf8.into_vec().into_boxed_slice();
                new_credentials.changed_credentials = true;
            }
            if let Some(utf8) = get_truthy_string_utf8(opts, global_object, b"region", true)? {
                new_credentials.credentials.region = utf8.into_vec().into_boxed_slice();
                new_credentials.changed_credentials = true;
            }
            if let Some(js_value) = opts.get_truthy(global_object, "endpoint")? {
                if !js_value.is_empty_or_undefined_or_null() {
                    if js_value.is_string() {
                        let str = BunString::from_js(js_value, global_object)?;
                        if str.tag() != BunStringTag::Empty && str.tag() != BunStringTag::Dead {
                            let utf8 = str.into_utf8();
                            let endpoint = utf8.slice();
                            if let Some(parsed) = URL::parse_s3_endpoint(endpoint) {
                                new_credentials.credentials.endpoint = parsed.host_with_path;

                                // Default to https://
                                // Only use http:// if the endpoint specifically starts with 'http://'
                                new_credentials.credentials.insecure_http = parsed.is_http;

                                new_credentials.changed_credentials = true;
                            } else if !endpoint.is_empty() {
                                // endpoint is not a valid URL
                                return Err(global_object.throw_invalid_argument_type_value(
                                    b"endpoint",
                                    b"string",
                                    js_value,
                                ));
                            }
                        }
                    } else {
                        return Err(global_object.throw_invalid_argument_type_value(
                            b"endpoint",
                            b"string",
                            js_value,
                        ));
                    }
                }
            }
            if let Some(utf8) = get_truthy_string_utf8(opts, global_object, b"bucket", true)? {
                new_credentials.credentials.bucket = utf8.into_vec().into_boxed_slice();
                new_credentials.changed_credentials = true;
            }

            if let Some(virtual_hosted_style) =
                opts.get_boolean_strict(global_object, "virtualHostedStyle")?
            {
                new_credentials.credentials.virtual_hosted_style = virtual_hosted_style;
                new_credentials.changed_credentials = true;
            }

            if let Some(utf8) = get_truthy_string_utf8(opts, global_object, b"sessionToken", true)?
            {
                new_credentials.credentials.session_token = utf8.into_vec().into_boxed_slice();
                new_credentials.changed_credentials = true;
            }

            if let Some(page_size) = opts.get_optional::<i64>(global_object, "pageSize")? {
                if page_size < MultiPartUploadOptions::MIN_SINGLE_UPLOAD_SIZE as i64
                    || page_size > MultiPartUploadOptions::MAX_SINGLE_UPLOAD_SIZE as i64
                {
                    return Err(global_object.throw_range_error(
                        page_size,
                        RangeErrorOptions {
                            min: MultiPartUploadOptions::MIN_SINGLE_UPLOAD_SIZE as i64,
                            max: MultiPartUploadOptions::MAX_SINGLE_UPLOAD_SIZE as i64,
                            field_name: b"pageSize",
                            ..Default::default()
                        },
                    ));
                } else {
                    new_credentials.options.part_size = page_size as u64;
                }
            }
            if let Some(part_size) = opts.get_optional::<i64>(global_object, "partSize")? {
                if part_size < MultiPartUploadOptions::MIN_SINGLE_UPLOAD_SIZE as i64
                    || part_size > MultiPartUploadOptions::MAX_SINGLE_UPLOAD_SIZE as i64
                {
                    return Err(global_object.throw_range_error(
                        part_size,
                        RangeErrorOptions {
                            min: MultiPartUploadOptions::MIN_SINGLE_UPLOAD_SIZE as i64,
                            max: MultiPartUploadOptions::MAX_SINGLE_UPLOAD_SIZE as i64,
                            field_name: b"partSize",
                            ..Default::default()
                        },
                    ));
                } else {
                    new_credentials.options.part_size = part_size as u64;
                }
            }

            if let Some(queue_size) = opts.get_optional::<i32>(global_object, "queueSize")? {
                if queue_size < 1 {
                    return Err(global_object.throw_range_error(
                        queue_size as i64,
                        RangeErrorOptions {
                            min: 1,
                            field_name: b"queueSize",
                            ..Default::default()
                        },
                    ));
                } else {
                    new_credentials.options.queue_size = queue_size.min(i32::from(u8::MAX)) as u8;
                }
            }

            if let Some(retry) = opts.get_optional::<i32>(global_object, "retry")? {
                if !(0..=255).contains(&retry) {
                    return Err(global_object.throw_range_error(
                        retry as i64,
                        RangeErrorOptions {
                            min: 0,
                            max: 255,
                            field_name: b"retry",
                            ..Default::default()
                        },
                    ));
                } else {
                    new_credentials.options.retry = retry as u8;
                }
            }
            if let Some(acl) =
                opts.get_optional_enum_from_map(global_object, "acl", &ACL::MAP, ACL_ONE_OF)?
            {
                new_credentials.acl = Some(acl);
            }

            if let Some(storage_class) = opts.get_optional_enum_from_map(
                global_object,
                "storageClass",
                &StorageClass::MAP,
                STORAGE_CLASS_ONE_OF,
            )? {
                new_credentials.storage_class = Some(storage_class);
            }

            if let Some(utf8) =
                get_truthy_string_utf8(opts, global_object, b"contentDisposition", true)?
            {
                if contains_newline_or_nul(utf8.slice()) {
                    return Err(global_object.throw_invalid_arguments(format_args!(
                        "contentDisposition must not contain newline characters (CR/LF) or null bytes"
                    )));
                }
                new_credentials.content_disposition = Some(utf8);
            }

            if let Some(utf8) = get_truthy_string_utf8(opts, global_object, b"type", true)? {
                if contains_newline_or_nul(utf8.slice()) {
                    return Err(global_object.throw_invalid_arguments(format_args!(
                        "type must not contain newline characters (CR/LF) or null bytes"
                    )));
                }
                new_credentials.content_type = Some(utf8);
            }

            if let Some(utf8) =
                get_truthy_string_utf8(opts, global_object, b"contentEncoding", true)?
            {
                if contains_newline_or_nul(utf8.slice()) {
                    return Err(global_object.throw_invalid_arguments(format_args!(
                        "contentEncoding must not contain newline characters (CR/LF) or null bytes"
                    )));
                }
                new_credentials.content_encoding = Some(utf8);
            }

            if let Some(request_payer) = opts.get_boolean_strict(global_object, "requestPayer")? {
                new_credentials.request_payer = request_payer;
            }

            new_credentials.metadata = get_metadata(opts, global_object)?;
            new_credentials.precondition = get_precondition(opts, global_object, conditions)?;
        } else if let Conditions::OfAWrite | Conditions::OfADelete = conditions
            && opts.is_string()
        {
            // `delete(key, etag)` would delete whatever the key has now.
            return Err(global_object
                .throw_invalid_arguments(format_args!("options must be an object or undefined")));
        }
    }
    if new_credentials.metadata.is_none() {
        new_credentials.metadata = default_metadata.cloned();
    }
    if let Conditions::OfAWrite = conditions {
        let metadata = new_credentials.metadata.as_deref();
        check_metadata_room(global_object, metadata, &new_credentials.precondition)?;
    }
    Ok(new_credentials)
}

/// What [`get_credentials_with_options`] would read now, for a write that begins later.
pub(crate) fn copy_options(options: JSValue, global: &JSGlobalObject) -> JsResult<JSValue> {
    const NAMES: [&str; 20] = [
        "accessKeyId",
        "secretAccessKey",
        "region",
        "endpoint",
        "bucket",
        "virtualHostedStyle",
        "sessionToken",
        "pageSize",
        "partSize",
        "queueSize",
        "retry",
        "acl",
        "storageClass",
        "contentDisposition",
        "type",
        "contentEncoding",
        "requestPayer",
        "metadata",
        "ifMatch",
        "ifNoneMatch",
    ];
    if !options.is_object() {
        return Ok(options);
    }
    let copy = JSValue::create_empty_object(global, NAMES.len());
    for name in NAMES {
        if let Some(value) = options.get(global, name)? {
            let value = match value.is_string() {
                true => value.to_js_string(global)?.to_js(),
                false => value,
            };
            copy.put(global, name.as_bytes(), value);
        }
    }
    Ok(copy)
}

/// A condition of a write is one more signed header of the request that has the metadata.
pub(crate) fn check_metadata_room(
    global: &JSGlobalObject,
    metadata: Option<&AmzHeaders>,
    precondition: &Precondition,
) -> JsResult<()> {
    let room = MAX_METADATA_ENTRIES - precondition.len();
    if !precondition.is_empty() && metadata.is_some_and(|it| it.entries().len() > room) {
        return Err(global.throw_invalid_arguments(format_args!(
            "metadata must not have more than {room} keys in a request with a condition"
        )));
    }
    Ok(())
}

/// `opts.ifMatch` and `opts.ifNoneMatch`, read or refused as `conditions` says.
fn get_precondition(
    opts: JSValue,
    global: &JSGlobalObject,
    conditions: Conditions,
) -> JsResult<Precondition> {
    use bun_jsc::CommonString;

    const IF_MATCH: &str = "ifMatch";
    const IF_NONE_MATCH: &str = "ifNoneMatch";

    if let Conditions::ReadLater = conditions {
        return Ok(Precondition::default());
    }
    // Only `undefined` is no condition: `Headers.get("etag")` is `null` for no header.
    let if_match = opts.get_common_string(global, CommonString::S3OptionIfMatch)?;
    let if_none_match = opts.get_common_string(global, CommonString::S3OptionIfNoneMatch)?;
    match conditions {
        Conditions::OfADelete if if_none_match.is_some() => {
            return Err(not_of_a_delete(global, IF_NONE_MATCH, IF_MATCH));
        }
        Conditions::Refused(call) => {
            let named = (if_match.map(|_| (IF_MATCH, "write(), writer() and delete()")))
                .or_else(|| if_none_match.map(|_| (IF_NONE_MATCH, "write() and writer()")));
            if let Some((name, takers)) = named {
                return Err(global.throw_invalid_arguments(format_args!(
                    "{name} is an option of {takers}, not of {call}"
                )));
            }
        }
        Conditions::OfAWrite | Conditions::OfADelete | Conditions::ReadLater => {}
    }
    precondition(
        global,
        if_match
            .map(|value| entity_tag_condition(global, IF_MATCH, value))
            .transpose()?,
        if_none_match
            .map(|value| entity_tag_condition(global, IF_NONE_MATCH, value))
            .transpose()?,
    )
}

/// The conditions that `fetch()` has for a write or a delete: its `If-Match` and `If-None-Match` headers.
pub(crate) fn precondition_of_headers(
    headers: &bun_http::Headers,
    of_a_delete: bool,
    global: &JSGlobalObject,
) -> JsResult<Precondition> {
    const IF_MATCH: &str = "If-Match";
    const IF_NONE_MATCH: &str = "If-None-Match";

    let condition = |name: &'static str| {
        (headers.get(name.as_bytes()))
            .map(|value| entity_tags(global, name, value))
            .transpose()
    };
    let if_none_match = condition(IF_NONE_MATCH)?;
    if of_a_delete && if_none_match.is_some() {
        return Err(not_of_a_delete(global, IF_NONE_MATCH, IF_MATCH));
    }
    precondition(global, condition(IF_MATCH)?, if_none_match)
}

/// DeleteObject does not read `If-None-Match`: it would delete the object that the caller meant to keep.
fn not_of_a_delete(
    global: &JSGlobalObject,
    if_none_match: &str,
    if_match: &str,
) -> bun_jsc::JsError {
    global.throw_invalid_arguments(format_args!(
        "{if_none_match} is not a condition of a delete: DeleteObject takes {if_match} only"
    ))
}

fn precondition(
    global: &JSGlobalObject,
    if_match: Option<Box<[u8]>>,
    if_none_match: Option<Box<[u8]>>,
) -> JsResult<Precondition> {
    Precondition::new(if_match, if_none_match).map_err(|_| {
        global.throw_invalid_arguments(format_args!(
            "a condition must be printable ASCII characters"
        ))
    })
}

/// `value` as the value of an `If-Match` or `If-None-Match` header, or of the `x-amz-copy-source-` one of a copy:
/// `*` or entity tags, as the service gave them. `name` is the option, for the errors.
pub(crate) fn entity_tag_condition(
    global: &JSGlobalObject,
    name: &'static str,
    value: JSValue,
) -> JsResult<Box<[u8]>> {
    if !value.is_string() {
        return Err(global.throw_invalid_argument_type_value(name, "string", value));
    }
    entity_tags(global, name, value.to_utf8(global)?.slice())
}

/// [`entity_tag_condition`], for a value that is text already.
pub(crate) fn entity_tags(
    global: &JSGlobalObject,
    name: &'static str,
    text: &[u8],
) -> JsResult<Box<[u8]>> {
    let entity_tag = strings::trim(text, b" ");
    // An empty condition would make the request unconditional without a word.
    if entity_tag.is_empty() {
        return Err(global.throw_invalid_arguments(format_args!("{name} must not be empty")));
    }
    if !entity_tag.iter().all(|&c| matches!(c, 0x20..=0x7E)) {
        return Err(global
            .throw_invalid_arguments(format_args!("{name} must be printable ASCII characters")));
    }
    Ok(Box::from(entity_tag))
}

/// An upload sends one `x-amz-meta-*` header for each key, next to the headers
/// `sign_request` makes and its `Content-Type`. With this many keys the HTTP
/// client still builds the request without allocating for its headers.
pub(crate) const MAX_METADATA_ENTRIES: usize = 238;

/// `opts.metadata`: the `x-amz-meta-*` headers of an upload. `None` when the
/// property is not there or `undefined`, and none of them for `null`.
fn get_metadata(opts: JSValue, global: &JSGlobalObject) -> JsResult<Option<Metadata>> {
    let Some(value) = opts.get(global, "metadata")? else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(Some(Metadata::default()));
    }
    // A `Map` or a `Headers` has no property to read, and would be none.
    let Some(object) = value.get_object().filter(|_| {
        matches!(
            value.js_type(),
            JSType::Object | JSType::FinalObject | JSType::ProxyObject
        )
    }) else {
        return Err(global.throw_invalid_argument_type_value(b"metadata", b"object", value));
    };

    let mut metadata = Metadata::default();
    let entries = JSPropertyIterator::init(
        global,
        object,
        PropertyIteratorOptions {
            skip_empty_name: false,
            include_value: true,
        },
    )?;
    if entries.len > MAX_METADATA_ENTRIES {
        return Err(global.throw_invalid_arguments(format_args!(
            "metadata must not have more than {MAX_METADATA_ENTRIES} keys"
        )));
    }
    while let Some((key, entry)) = entries.next()? {
        if !entry.is_string() {
            return Err(global.throw_invalid_argument_type_value(
                format!("metadata.{key}"),
                b"string",
                entry,
            ));
        }
        let entry = entry.to_utf8(global)?;
        if let Err(err) = metadata.insert(key.to_utf8().slice(), entry.slice()) {
            return Err(match err {
                MetadataError::InvalidKey => global.throw_invalid_arguments(format_args!(
                    "metadata key \"{key}\" must be a valid HTTP header name"
                )),
                MetadataError::InvalidValue => global.throw_invalid_arguments(format_args!(
                    "metadata value of \"{key}\" must be printable ASCII characters"
                )),
                MetadataError::DuplicateKey => global.throw_invalid_arguments(format_args!(
                    "metadata has more than one \"{key}\" key (keys are case-insensitive)"
                )),
            });
        }
    }
    Ok(Some(metadata))
}

fn contains_newline_or_nul(value: &[u8]) -> bool {
    strings::index_of_any(value, b"\r\n\0").is_some()
}
