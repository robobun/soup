use super::error_response::ErrorResponse;
use super::field_message::FieldMessage;
use super::field_type::FieldType;
use super::new_reader::NewReader;
use crate::postgres::{AnyPostgresError, PostgresErrorOptions};

/// The frame of an [`ErrorResponse`], for something that fails no statement. Its fields borrow from the read buffer.
pub struct NoticeResponse<'a> {
    /// Empty when the server sent none.
    pub message: &'a [u8],
    /// `code` stays empty: an error has one of Bun's there, and the SQLSTATE of both is `errno`. A field with no
    /// value is `None`, as it is on the error that [`ErrorResponse`] makes.
    pub fields: PostgresErrorOptions<'a>,
}

impl<'a> NoticeResponse<'a> {
    /// For a connection that nobody listens to: no field is looked at.
    #[inline]
    pub fn skip(reader: &NewReader<'_>) -> Result<(), AnyPostgresError> {
        ErrorResponse::skip(reader)
    }

    /// Refuses what [`Self::skip`] refuses, and the bytes behind the end of the list that `skip` leaves for the
    /// connection to refuse. So a frame that fails the connection is never somebody's notice first.
    pub fn decode(reader: &NewReader<'a>) -> Result<Self, AnyPostgresError> {
        let mut remaining = reader.body_length()?;
        let mut notice = Self {
            message: b"",
            fields: PostgresErrorOptions::default(),
        };
        while let Some((field, value)) = FieldMessage::next_in_list(reader, &mut remaining)? {
            notice.set(field, value);
        }
        if remaining != 0 {
            return Err(AnyPostgresError::InvalidMessage);
        }
        Ok(notice)
    }

    /// The last one of a field counts, as in `ErrorResponse`, so the severity is the one that is not translated.
    fn set(&mut self, field: FieldType, value: &'a [u8]) {
        let fields = &mut self.fields;
        let slot = match field {
            FieldType::MESSAGE => {
                self.message = value;
                return;
            }
            FieldType::SEVERITY | FieldType::SEVERITY_NOT_LOCALIZED => &mut fields.severity,
            FieldType::CODE => &mut fields.errno,
            FieldType::DETAIL => &mut fields.detail,
            FieldType::HINT => &mut fields.hint,
            FieldType::POSITION => &mut fields.position,
            FieldType::INTERNAL_POSITION => &mut fields.internal_position,
            FieldType::INTERNAL => &mut fields.internal_query,
            FieldType::WHERE => &mut fields.r#where,
            FieldType::SCHEMA => &mut fields.schema,
            FieldType::TABLE => &mut fields.table,
            FieldType::COLUMN => &mut fields.column,
            FieldType::DATATYPE => &mut fields.data_type,
            FieldType::CONSTRAINT => &mut fields.constraint,
            FieldType::FILE => &mut fields.file,
            FieldType::LINE => &mut fields.line,
            FieldType::ROUTINE => &mut fields.routine,
            _ => return,
        };
        *slot = (!value.is_empty()).then_some(value);
    }
}
