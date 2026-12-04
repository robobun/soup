use super::*;

const HASH: &[u8] = b"UNSIGNED-PAYLOAD";
const DATE: &[u8] = b"20260101T000000Z";

fn tag(text: &str) -> Option<Box<[u8]>> {
    Some(text.as_bytes().into())
}

fn metadata(keys: &[&str]) -> Metadata {
    let mut metadata = Metadata::default();
    for key in keys {
        metadata.insert(key.as_bytes(), b"v").unwrap();
    }
    metadata
}

/// The canonical request of a `PUT` with an ACL and a storage class, and what it lists as signed.
fn canonical(list: Option<&AmzHeaders>) -> (String, String) {
    let key = SignedHeadersKey {
        acl: true,
        storage_class: true,
        ..Default::default()
    };
    let mut fixed = [0u8; 256];
    let signed = match list {
        Some(list) => SignedHeaders::with_metadata(key, false, list),
        None => SignedHeaders::get(key, &mut fixed).to_vec(),
    };
    let mut buffer = [0u8; 1024];
    let request = CanonicalRequest::format(
        &mut buffer,
        key,
        b"PUT",
        b"/bucket/key",
        b"",
        None,
        None,
        None,
        b"host.example",
        Some(b"private"),
        HASH,
        DATE,
        list,
        None,
        Some(b"STANDARD"),
        &signed,
    )
    .unwrap();
    let text = |bytes: &[u8]| String::from_utf8(bytes.to_vec()).unwrap();
    (text(request), text(&signed))
}

#[test]
fn the_conditions_are_signed_between_host_and_acl() {
    let metadata = metadata(&["b", "a"]);
    let conditions = Precondition::new(tag("\"etag\""), tag("*")).unwrap();
    let list = conditions.signed_with(Some(&metadata));
    let (request, signed) = canonical(Some(&list));
    assert_eq!(
        signed,
        "host;if-match;if-none-match;x-amz-acl;x-amz-content-sha256;x-amz-date;x-amz-meta-a;x-amz-meta-b;x-amz-storage-class"
    );
    assert_eq!(
        request,
        [
            "PUT\n/bucket/key\n\n",
            "host:host.example\n",
            "if-match:\"etag\"\n",
            "if-none-match:*\n",
            "x-amz-acl:private\n",
            "x-amz-content-sha256:UNSIGNED-PAYLOAD\n",
            "x-amz-date:20260101T000000Z\n",
            "x-amz-meta-a:v\n",
            "x-amz-meta-b:v\n",
            "x-amz-storage-class:STANDARD\n",
            "\n",
            &signed,
            "\nUNSIGNED-PAYLOAD",
        ]
        .concat()
    );
}

#[test]
fn one_condition_without_other_headers() {
    let list = Precondition::new(None, tag("*")).unwrap().signed_with(None);
    let (request, signed) = canonical(Some(&list));
    assert_eq!(
        signed,
        "host;if-none-match;x-amz-acl;x-amz-content-sha256;x-amz-date;x-amz-storage-class"
    );
    assert_eq!(
        request,
        [
            "PUT\n/bucket/key\n\n",
            "host:host.example\n",
            "if-none-match:*\n",
            "x-amz-acl:private\n",
            "x-amz-content-sha256:UNSIGNED-PAYLOAD\n",
            "x-amz-date:20260101T000000Z\n",
            "x-amz-storage-class:STANDARD\n",
            "\n",
            &signed,
            "\nUNSIGNED-PAYLOAD",
        ]
        .concat()
    );
    let names: Vec<_> = list.entries().iter().map(AmzHeader::name).collect();
    assert_eq!(names, [b"if-none-match"]);
}

#[test]
fn the_conditions_the_headers_of_a_copy_and_the_metadata_each_have_their_place() {
    let mut headers = metadata(&["a"]).into_headers();
    headers
        .insert(b"x-amz-copy-source", b"/bucket/source")
        .unwrap();
    headers
        .insert(b"x-amz-metadata-directive", b"REPLACE")
        .unwrap();
    let list = Precondition::new(tag("*"), None)
        .unwrap()
        .signed_with(Some(&headers));
    let (request, signed) = canonical(Some(&list));
    assert_eq!(
        signed,
        "host;if-match;x-amz-acl;x-amz-content-sha256;x-amz-copy-source;x-amz-date;x-amz-meta-a;x-amz-metadata-directive;x-amz-storage-class"
    );
    assert_eq!(
        request,
        [
            "PUT\n/bucket/key\n\n",
            "host:host.example\n",
            "if-match:*\n",
            "x-amz-acl:private\n",
            "x-amz-content-sha256:UNSIGNED-PAYLOAD\n",
            "x-amz-copy-source:/bucket/source\n",
            "x-amz-date:20260101T000000Z\n",
            "x-amz-meta-a:v\n",
            "x-amz-metadata-directive:REPLACE\n",
            "x-amz-storage-class:STANDARD\n",
            "\n",
            &signed,
            "\nUNSIGNED-PAYLOAD",
        ]
        .concat()
    );
}

#[test]
fn a_value_that_is_not_a_header_value_is_no_condition() {
    for value in ["", "a\nb", "\u{e9}", "\t"] {
        assert!(Precondition::new(tag(value), None).is_err());
        assert!(Precondition::new(None, tag(value)).is_err());
    }
}

#[test]
fn a_request_without_a_condition_is_signed_as_without_a_list() {
    let (request, signed) = canonical(None);
    assert_eq!(
        signed,
        "host;x-amz-acl;x-amz-content-sha256;x-amz-date;x-amz-storage-class"
    );
    let empty = Precondition::default();
    assert!(empty.is_empty() && empty.len() == 0);
    assert_eq!(canonical(Some(&empty.signed_with(None))), (request, signed));
}
