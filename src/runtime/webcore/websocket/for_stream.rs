//! What src/js/internal/websocket_stream.ts is built on.

use bun_core::String as BunString;
use bun_jsc::bindgen::{JsLocal, JsScope, Result};
use bun_jsc::{DOMExceptionCode, JSArrayBuffer, JSArrayBufferView, JSObject, WeakDomContext};
use bun_websocket::frame::Opcode;

use super::client::Frame;
use super::diagnostics;
use super::options::{Options, TlsOptions};
use super::payload::{Accept, Payload};
use super::request::{Request, Target};
use super::{BinaryType, CreatedBy, Flags, Handlers, Object, State, WebSocket, WebSocketRef};

/// What `sendForStream()` returns.
#[repr(u8)]
enum Sent {
    /// The socket is not open, and nothing was sent.
    NotOpen = 0,
    /// The transport took all of it.
    Whole = 1,
    /// A part waits in the send queue. `handlers.drain` is called once it has left.
    Queued = 2,
}

/// The URL that a stream for `url` and `options.protocols` connects to. What `new WebSocket()` refuses with a
/// `SyntaxError` is a `SyntaxError` `DOMException` here, as the draft of `WebSocketStream` asks.
pub(crate) fn validate_for_stream<'a>(
    cx: &mut JsScope<'a>,
    url: &BunString,
    object: JsLocal<'a, JSObject>,
) -> Result<'a, BunString> {
    let options = Options::from_object(cx, object)?;
    let target = Target::new(url, &options.protocols, true).map_err(|refusal| {
        (cx.heap).dom_exception(DOMExceptionCode::SyntaxError, format_args!("{refusal}"))
    })?;
    let (_, url) = Request::new(target, TlsOptions::default(), None);
    Ok(url.href())
}

/// As `new WebSocket(url, options)`, but it tells `handlers.drain` and `handlers.conclude` on `owner` in place
/// of the `ws` module, a binary message is an `ArrayBuffer`, and the `undici:websocket:*` channels of
/// `node:diagnostics_channel` hear nothing of it: their messages would hand out the socket.
pub(crate) fn create_web_socket_for_stream<'a>(
    cx: &mut JsScope<'a>,
    url: &BunString,
    object: JsLocal<'a, JSObject>,
    owner: JsLocal<'a, JSObject>,
    table: JsLocal<'a, JSObject>,
) -> Result<'a, Object<'a>> {
    let context = WeakDomContext::current(&cx.heap);
    let mut options = Options::from_object(cx, object)?;
    options.connected.reports_to_handlers = true;
    let created_by = CreatedBy::Ws(Handlers { owner, table });
    let tracer = diagnostics::create_request_tracer(cx, &context)?;
    let this = WebSocket::open(cx, &context, created_by, url, options, tracer)?;
    (this.payload_guard().binary_type).set(BinaryType::ArrayBuffer);
    Ok(this)
}

/// `(BufferSource or USVString)`: a `Blob` is text, as every other object is.
fn chunk_payload<'a>(cx: &mut JsScope<'a>, chunk: JsLocal<'a>) -> Result<'a, Payload<'a>> {
    let is_fixed = if let Some(view) = chunk.downcast::<JSArrayBufferView>() {
        !view.is_shared() && !view.is_resizable()
    } else if let Some(buffer) = chunk.downcast::<JSArrayBuffer>() {
        !buffer.is_shared() && buffer.max_byte_length().is_none()
    } else if chunk.as_string().is_some() {
        true
    } else {
        return Ok(Payload::Text(chunk.to_usv_string(cx)?.view(&cx.heap)?));
    };
    if !is_fixed {
        return Err(cx.heap.type_error(format_args!(
            "A chunk written to a WebSocketStream must not be a SharedArrayBuffer, a resizable ArrayBuffer, or a view of one"
        )));
    }
    Payload::from_js(cx, chunk, "send", Accept::FixedBuffers)
}

/// One message. The bytes of `chunk` are copied before it returns.
pub(crate) fn send_for_stream<'a>(
    cx: &mut JsScope<'a>,
    socket: &WebSocketRef,
    chunk: JsLocal<'a>,
) -> Result<'a, u8> {
    let payload = chunk_payload(cx, chunk)?;
    if socket.state.get() != State::Open {
        return Ok(Sent::NotOpen as u8);
    }
    let opcode = match payload {
        Payload::Text(_) => Opcode::Text,
        _ => Opcode::Binary,
    };
    socket.send_frame(cx, &payload, Frame::whole(opcode))?;
    if socket.state.get() != State::Open || socket.get_buffered_amount() == 0 {
        return Ok(Sent::Whole as u8);
    }
    socket.set(Flags::AWAITS_DRAIN, true);
    Ok(Sent::Queued as u8)
}
