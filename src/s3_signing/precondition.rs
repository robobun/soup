//! The conditions of a write or a delete: the `If-Match` and `If-None-Match` headers of PutObject,
//! CompleteMultipartUpload and DeleteObject. Only this file names them for a request.

use crate::metadata::{AmzHeader, AmzHeaders, MetadataError, sorts_before};

const IF_MATCH: &[u8] = b"if-match";
const IF_NONE_MATCH: &[u8] = b"if-none-match";

// `sign_request` writes the conditions of an `AmzHeaders` between these two headers, in this order.
const _: () = {
    assert!(sorts_before(AmzHeaders::BEFORE_CONDITIONS, IF_MATCH));
    assert!(sorts_before(IF_MATCH, IF_NONE_MATCH));
    assert!(sorts_before(IF_NONE_MATCH, AmzHeaders::AFTER_CONDITIONS));
};

/// What the service compares with the object that the key has now, before it writes or deletes.
/// A condition is a signed header: a request that loses one on the way is refused, not applied.
#[derive(Clone, Default)]
pub struct Precondition {
    if_match: Option<Box<[u8]>>,
    if_none_match: Option<Box<[u8]>>,
}

impl Precondition {
    /// The most headers that a request has for its conditions.
    pub const MAX_HEADERS: usize = 2;

    /// Each value is a list of entity tags or `*`, in printable ASCII and not empty.
    pub fn new(
        if_match: Option<Box<[u8]>>,
        if_none_match: Option<Box<[u8]>>,
    ) -> Result<Self, MetadataError> {
        let is_header_value = |value: &Option<Box<[u8]>>| {
            (value.as_deref()).is_none_or(|value| {
                !value.is_empty() && value.iter().all(|&c| c == b' ' || c.is_ascii_graphic())
            })
        };
        if !is_header_value(&if_match) || !is_header_value(&if_none_match) {
            return Err(MetadataError::InvalidValue);
        }
        Ok(Self {
            if_match,
            if_none_match,
        })
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.if_match.is_none() && self.if_none_match.is_none()
    }

    /// The number of headers.
    #[inline]
    pub fn len(&self) -> usize {
        usize::from(self.if_match.is_some()) + usize::from(self.if_none_match.is_some())
    }

    /// The list that `sign_request` signs for a request with these conditions and with `headers`.
    pub fn signed_with(&self, headers: Option<&AmzHeaders>) -> AmzHeaders {
        let conditions = [
            (IF_MATCH, &self.if_match),
            (IF_NONE_MATCH, &self.if_none_match),
        ];
        let conditions = conditions.into_iter().filter_map(|(name, value)| {
            let value = value.as_deref()?;
            Some(AmzHeader::new(name.into(), value.into()))
        });
        AmzHeaders::with_conditions(conditions, headers)
    }
}
