//! Similar to `IOWriter` but for reading.
//!
//! *NOTE* This type is reference counted via `Rc`; see the `Drop` impl note.

use core::cell::{Cell, RefCell};

#[cfg(not(windows))]
use bun_event_loop::AnyTaskWithExtraContext::{AnyTaskWithExtraContext, MiniTask};
use bun_io::{BufferedReader, IoEvent, Owner, PollTag, ReadResult};
#[cfg(not(windows))]
use bun_ptr::CellExt as _;
use bun_sys::{self as sys, Fd};

#[cfg(not(windows))]
use crate::shell::interpreter::is_pollable;
use crate::shell::interpreter::{
    EventLoopHandle, Interpreter, NodeId, ShellInterpreter, ShellInterpreterPtr,
};
use crate::shell::yield_::Yield;

// ──────────────────────────────────────────────────────────────────────────
// ChildPtr
// ──────────────────────────────────────────────────────────────────────────

/// In the NodeId-arena port, listeners are identified by `(NodeId, ReaderTag)`
/// — the node id of the owning Cmd plus a tag saying which builtin impl to
/// dispatch the `on_read_chunk`/`on_reader_done` callback to.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct ChildPtr {
    pub node: NodeId,
    pub(crate) tag: ReaderTag,
}

#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ReaderTag {
    Cat,
    Wc,
    Head,
    Tail,
    Sort,
    Uniq,
    Cut,
}

// PERF: an inline small-vec may be worth it — profile if hot.
type Readers = Vec<ChildPtr>;

// ──────────────────────────────────────────────────────────────────────────
// IOReader
// ──────────────────────────────────────────────────────────────────────────

pub(crate) struct IOReader {
    /// Declared before `file`: the poll is unregistered before the fd is closed.
    reader: BufferedReader,
    #[cfg(not(windows))]
    file: sys::CloseOnDrop,
    /// `None` after EOF if `should_close_on_eof`.
    #[cfg(windows)]
    file: RefCell<Option<sys::CloseOnDrop>>,
    /// Listeners for the in-flight read (see `take_readers`).
    readers: RefCell<Readers>,
    /// The reader is paused until a listener calls `resume()` (see `nobody_ready`).
    paused: Cell<bool>,
    evtloop: EventLoopHandle,
    #[cfg(windows)]
    is_reading: Cell<bool>,
    /// True after EOF. The Windows reader closes its source at EOF.
    #[cfg(windows)]
    reached_eof: Cell<bool>,
    #[cfg(windows)]
    should_close_on_eof: Cell<bool>,
    /// An [`UnpolledReadTask`] is queued on the event loop; `start()` must
    /// not queue a second one.
    #[cfg(not(windows))]
    unpolled_read_queued: Cell<bool>,
    /// What the last read failed with. The reader does not read an fd again
    /// after a read of it failed (`ReaderFlags::READ_FAILED`), so
    /// [`run_unpolled_read`](IOReader::run_unpolled_read) tells a listener
    /// that starts later of the same failure.
    #[cfg(not(windows))]
    read_error: Cell<Option<sys::Error>>,
    /// Backref so async read callbacks can drive `Yield::run`. `None` for root stdin until `set_interp`.
    interp: Cell<Option<ShellInterpreterPtr>>,
    /// Set by [`IOReader::end_for_readers`]: the script was killed, and a
    /// listener that turns to this input later finds it at its end as well.
    ended: Cell<bool>,
}

impl IOReader {
    pub(crate) fn init(
        file: sys::File,
        evtloop: EventLoopHandle,
        interp: Option<ShellInterpreterPtr>,
    ) -> std::rc::Rc<IOReader> {
        let fd = file.fd();
        let this = std::rc::Rc::new(IOReader {
            reader: BufferedReader::init(),
            #[cfg(not(windows))]
            file: file.into(),
            #[cfg(windows)]
            file: RefCell::new(Some(file.into())),
            readers: RefCell::default(),
            paused: Cell::new(false),
            evtloop,
            #[cfg(windows)]
            is_reading: Cell::new(false),
            #[cfg(windows)]
            reached_eof: Cell::new(false),
            #[cfg(windows)]
            should_close_on_eof: Cell::new(false),
            #[cfg(not(windows))]
            unpolled_read_queued: Cell::new(false),
            #[cfg(not(windows))]
            read_error: Cell::new(None),
            interp: Cell::new(interp),
            ended: Cell::new(false),
        });
        let ptr = std::rc::Rc::as_ptr(&this);
        let owner = Owner::new(PollTag::ShellIoReader, ptr.cast_mut().cast());
        // SAFETY: `owner` points to the heap allocation that holds this reader.
        unsafe { this.reader.set_owner(owner) };
        crate::shell_log!("IOReader(0x{:x}, fd={}) create", ptr as usize, fd);
        this
    }

    /// For a file that no other command shares. Closes it at EOF on Windows, where an open handle blocks renaming its directory.
    pub(crate) fn init_exclusive(
        file: sys::File,
        evtloop: EventLoopHandle,
        interp: Option<ShellInterpreterPtr>,
    ) -> std::rc::Rc<IOReader> {
        let this = Self::init(file, evtloop, interp);
        #[cfg(windows)]
        this.should_close_on_eof.set(true);
        this
    }

    /// `interp` must outlive this reader (it owns the IO struct that holds this `Rc`).
    #[inline]
    pub(crate) fn set_interp(&self, interp: ShellInterpreterPtr) {
        self.interp.set(Some(interp));
    }

    #[inline]
    pub(crate) fn fd(&self) -> Fd {
        #[cfg(not(windows))]
        return self.file.fd();
        #[cfg(windows)]
        return self
            .file
            .borrow()
            .as_ref()
            .map_or(Fd::INVALID, |file| file.fd());
    }

    pub(crate) fn memory_cost(&self) -> usize {
        let readers = self.readers.try_borrow().map_or(0, |it| it.capacity());
        core::mem::size_of::<IOReader>() + readers * core::mem::size_of::<ChildPtr>()
    }

    #[inline]
    fn io_evtloop(&self) -> bun_io::EventLoopHandle {
        self.evtloop.as_event_loop_ctx()
    }

    /// Only does things on windows.
    #[inline]
    fn set_reading(&self, reading: bool) {
        #[cfg(windows)]
        {
            self.is_reading.set(reading);
        }
        let _ = reading;
    }

    /// Idempotent function to start the reading. The caller's trampoline is on the stack,
    /// so a failure to start is returned as a continuation (see `finish_listeners`).
    pub(crate) fn start(self: &std::rc::Rc<Self>) -> Yield {
        if self.ended.get() {
            return Yield::OnIoReaderDone(std::rc::Rc::clone(self), None);
        }
        #[cfg(windows)]
        if self.reached_eof.get() {
            return Yield::OnIoReaderDone(std::rc::Rc::clone(self), None);
        }
        self.paused.set(false);
        match self.start_impl() {
            Ok(()) => Yield::suspended(),
            Err(e) => {
                self.set_reading(false);
                Yield::OnIoReaderDone(std::rc::Rc::clone(self), Some(e))
            }
        }
    }

    #[cfg(not(windows))]
    fn start_impl(self: &std::rc::Rc<Self>) -> sys::Result<()> {
        let r = &self.reader;
        let _ = r.unpause();
        let fd = self.fd();
        if !is_pollable(fd) {
            // epoll/kqueue refuse regular files (and bun treats /dev/null
            // and other character devices the same way), so the fd is
            // handed over unpolled and read on the next event-loop turn.
            // The chunks and completion then reach the builtin through the
            // same callbacks, from the same stack depth, as a polled read.
            // The reader is started once: a later listener only queues the read.
            if r.get_fd() != fd {
                let _ = r.start(self.io_evtloop(), sys::MaybeOwnedFile::Borrowed(fd), false)?;
            }
            self.queue_unpolled_read();
            return Ok(());
        }
        // After a read finishes, the one-shot poll has fired but is still registered,
        // so checking `is_registered()` would skip the read a later listener needs.
        if r.has_pending_read() {
            return Ok(());
        }
        match r.start(self.io_evtloop(), sys::MaybeOwnedFile::Borrowed(fd), true)? {
            ReadResult::Err(err) => Err(err),
            ReadResult::Pending | ReadResult::Done => Ok(()),
        }
    }

    #[cfg(windows)]
    fn start_impl(&self) -> sys::Result<()> {
        if self.is_reading.replace(true) {
            return Ok(());
        }
        if self.reader.has_source() {
            return self.reader.start_with_current_source();
        }
        let file = sys::MaybeOwnedFile::Borrowed(self.fd());
        self.reader.start_as_file(self.io_evtloop(), file)
    }

    /// A listener has written the chunks it got. Reads on if the reader was paused for that.
    pub(crate) fn resume(self: &std::rc::Rc<Self>) -> Yield {
        if !self.paused.get() {
            return Yield::suspended();
        }
        self.start()
    }

    /// Every listener, if one is left, still writes the chunks it got. Reading on would queue input without bound.
    fn nobody_ready(&self, interp: &ShellInterpreter) -> bool {
        let readers = self.readers.borrow();
        readers.is_empty()
            || interp.with_mut(|interp| readers.iter().all(|r| awaits_write(*r, interp)))
    }

    /// Queue [`UnpolledReadTask`]. The task holds the reader weakly: once the
    /// interpreter has dropped the reader, nobody waits for the read.
    #[cfg(not(windows))]
    fn queue_unpolled_read(self: &std::rc::Rc<Self>) {
        if self.unpolled_read_queued.replace(true) {
            return;
        }
        let task = Box::new(UnpolledReadTask {
            reader: std::rc::Rc::downgrade(self),
            mini_task: AnyTaskWithExtraContext::default(),
        });
        match self.evtloop {
            EventLoopHandle::Js { owner } => owner.enqueue_task(bun_jsc::Task::from_boxed(task)),
            EventLoopHandle::Mini(mini) => {
                mini.inbox.post_intrusive(task, |this| &mut this.mini_task);
            }
        }
    }

    /// Reads a non-pollable fd (regular file, `/dev/null`, ...) to EOF in one
    /// go. The chunks and then EOF or the error reach the listeners the way
    /// a polled read delivers them.
    #[cfg(not(windows))]
    fn run_unpolled_read(&self) {
        self.unpolled_read_queued.set(false);
        let Some(interp) = self.interp.get() else {
            return;
        };
        // SAFETY: the task found this reader live, and the interpreter owns it.
        let interp = unsafe { interp.get() };
        if let Some(err) = self.read_error.with_taken(|err| err.clone()) {
            self.on_reader_error(interp, &err);
            return;
        }
        self.read(interp, None);
    }

    /// Only adds if not already present.
    pub(crate) fn add_reader(&self, reader: ChildPtr) {
        let mut readers = self.readers.borrow_mut();
        if !readers.contains(&reader) {
            readers.push(reader);
        }
    }

    /// Unregister a listener; no-op if it was never added.
    pub(crate) fn remove_reader(&self, reader: ChildPtr) {
        let mut readers = self.readers.borrow_mut();
        if let Some(idx) = readers.iter().position(|r| *r == reader) {
            readers.swap_remove(idx);
        }
    }

    /// The script was killed: every listener sees the end of the input now, as
    /// if the fd had reached EOF, and finishes the way it does then. So does a
    /// listener that only [`start`](Self::start)s afterwards. With no listener
    /// left the read loop stops at its next chunk, so whatever else the fd
    /// delivers stays unread. The last listener's `Yield` is handed back for
    /// the caller's trampoline; the others are run here.
    pub(crate) fn end_for_readers(&self, interp: &ShellInterpreter) -> Yield {
        self.ended.set(true);
        self.finish_listeners(interp, None)
    }

    /// A listener may drop every other `Rc`.
    pub(crate) fn on_io(self: &std::rc::Rc<Self>, event: IoEvent) {
        // Not the end of the input: the script stops here, and `ShellInterpreter::drop` frees its commands.
        #[cfg(windows)]
        if let IoEvent::Read(bun_io::pipe_reader::ReadEvent::VmTeardown) = event {
            return self.reader.deinit();
        }
        let Some(interp) = self.interp.get() else {
            return;
        };
        // SAFETY: the interpreter owns this reader.
        let interp = unsafe { interp.get() };
        self.read(interp, Some(event));
    }

    /// `event` is the poll event that woke the reader, if one did. The caller holds an `Rc`.
    fn read(&self, interp: &ShellInterpreter, event: Option<IoEvent>) {
        let result = self
            .reader
            .read_chunks(self.io_evtloop(), event, |chunk, state| {
                self.on_read_chunk(interp, &chunk, state)
            });
        match result {
            ReadResult::Pending => {}
            ReadResult::Done => self.on_reader_done(interp),
            ReadResult::Err(err) => self.on_reader_error(interp, &err),
        }
    }

    fn on_read_chunk(
        &self,
        interp: &ShellInterpreter,
        chunk: &[u8],
        has_more: bun_io::ReadState,
    ) -> bool {
        self.set_reading(false);
        let mut i = 0usize;
        loop {
            // Copied out: the listener may call `add_reader`/`remove_reader`.
            let Some(&r) = self.readers.borrow().get(i) else {
                break;
            };
            let mut remove = false;
            interp.resume(|interp| dispatch_read_chunk(r, chunk, &mut remove, interp));
            if remove {
                self.readers.borrow_mut().swap_remove(i);
            } else {
                i += 1;
            }
        }

        // With no listener left (a `head` that has what it needs unregisters
        // mid-stream) the read loop is told to stop instead of draining the
        // source into nothing; `start()` from a later listener re-arms it.
        // Windows ignores the return value and keeps reading until the last
        // `Rc` drops and closes the handle.
        let should_continue =
            has_more != bun_io::ReadState::Eof && !self.readers.borrow().is_empty();
        if should_continue && self.nobody_ready(interp) {
            self.paused.set(true);
            self.reader.pause();
            return false;
        }
        if should_continue {
            // The caller re-arms after we return (on posix, based on the `bool` below).
            self.set_reading(true);
        }
        should_continue
    }

    fn on_reader_error(&self, interp: &ShellInterpreter, err: &sys::Error) {
        self.set_reading(false);
        #[cfg(not(windows))]
        self.read_error.set(Some(err.clone()));
        for r in self.take_readers() {
            // Re-derive a fresh SystemError per callee (see
            // IOWriter.on_error note).
            let ee = err.to_shell_system_error();
            dispatch_reader_done(r, Some(ee), interp).run(interp);
        }
    }

    fn on_reader_done(&self, interp: &ShellInterpreter) {
        self.set_reading(false);
        // Set this before notifying listeners, because a notification can start the next `cat`.
        #[cfg(windows)]
        {
            self.reached_eof.set(true);
            if self.should_close_on_eof.get() {
                self.file.take();
            }
        }
        for r in self.take_readers() {
            dispatch_reader_done(r, None, interp).run(interp);
        }
    }

    /// Reports EOF (`None`) or an error to the listeners for `start()`. Returns the last
    /// continuation instead of running it, so consecutive `cat`s don't nest `Yield::run` calls.
    pub(crate) fn finish_listeners(
        &self,
        interp: &ShellInterpreter,
        err: Option<&sys::Error>,
    ) -> Yield {
        let mut readers = self.take_readers();
        let last = readers.pop();
        let done = |r| dispatch_reader_done(r, err.map(sys::Error::to_shell_system_error), interp);
        for r in readers {
            done(r).run(interp);
        }
        match last {
            Some(r) => done(r),
            None => Yield::suspended(),
        }
    }

    /// Removes and returns the finished read's listeners. The next read would notify a
    /// stale entry again, and by then its `NodeId` may be recycled.
    fn take_readers(&self) -> Readers {
        self.readers.take()
    }
}

/// The hop [`IOReader::queue_unpolled_read`] queues.
#[cfg(not(windows))]
pub(crate) struct UnpolledReadTask {
    reader: std::rc::Weak<IOReader>,
    mini_task: AnyTaskWithExtraContext,
}

#[cfg(not(windows))]
impl bun_event_loop::BoxedTask for UnpolledReadTask {
    const TAG: bun_event_loop::TaskTag = bun_event_loop::task_tag::ShellIOReaderUnpolledRead;
    fn release_unrun(self: Box<Self>) {}
    /// See [`ShellTask`](crate::shell::interpreter::ShellTask): a step of a shell script always runs.
    fn context(&self) -> bun_event_loop::ContextId {
        bun_event_loop::ContextId::NONE
    }
}

#[cfg(not(windows))]
impl MiniTask for UnpolledReadTask {
    fn run_from_main_thread(self: Box<Self>) {
        if let Some(reader) = self.reader.upgrade() {
            reader.run_unpolled_read();
        }
    }
}

// ──────────────────────────────────────────────────────────────────────────
// Hoisted dispatch (NodeId-arena port of `IOReaderChildPtr.onReadChunk` /
// `.onReaderDone`)
// ──────────────────────────────────────────────────────────────────────────

fn dispatch_read_chunk(
    child: ChildPtr,
    chunk: &[u8],
    remove: &mut bool,
    interp: &mut Interpreter,
) -> Yield {
    match child.tag {
        ReaderTag::Cat => {
            crate::shell::builtins::cat::Cat::on_io_reader_chunk(interp, child.node, chunk, remove)
        }
        ReaderTag::Wc => {
            crate::shell::builtins::wc::Wc::on_io_reader_chunk(interp, child.node, chunk, remove)
        }
        ReaderTag::Head => crate::shell::builtins::head_tail::Head::on_io_reader_chunk(
            interp, child.node, chunk, remove,
        ),
        ReaderTag::Tail => crate::shell::builtins::head_tail::Tail::on_io_reader_chunk(
            interp, child.node, chunk, remove,
        ),
        ReaderTag::Sort => crate::shell::builtins::sort_uniq::Sort::on_io_reader_chunk(
            interp, child.node, chunk, remove,
        ),
        ReaderTag::Uniq => crate::shell::builtins::sort_uniq::Uniq::on_io_reader_chunk(
            interp, child.node, chunk, remove,
        ),
        ReaderTag::Cut => {
            crate::shell::builtins::cut::Cut::on_io_reader_chunk(interp, child.node, chunk, remove)
        }
    }
}

fn awaits_write(child: ChildPtr, interp: &Interpreter) -> bool {
    match child.tag {
        ReaderTag::Cat => crate::shell::builtins::cat::Cat::awaits_write(interp, child.node),
        ReaderTag::Cut => crate::shell::builtins::cut::Cut::awaits_write(interp, child.node),
        ReaderTag::Wc | ReaderTag::Head | ReaderTag::Tail | ReaderTag::Sort | ReaderTag::Uniq => {
            false
        }
    }
}

fn dispatch_reader_done(
    child: ChildPtr,
    err: Option<sys::SystemError>,
    interp: &ShellInterpreter,
) -> Yield {
    interp.with_mut(|interp| match child.tag {
        ReaderTag::Cat => {
            crate::shell::builtins::cat::Cat::on_io_reader_done(interp, child.node, err)
        }
        ReaderTag::Wc => crate::shell::builtins::wc::Wc::on_io_reader_done(interp, child.node, err),
        ReaderTag::Head => {
            crate::shell::builtins::head_tail::Head::on_io_reader_done(interp, child.node, err)
        }
        ReaderTag::Tail => {
            crate::shell::builtins::head_tail::Tail::on_io_reader_done(interp, child.node, err)
        }
        ReaderTag::Sort => {
            crate::shell::builtins::sort_uniq::Sort::on_io_reader_done(interp, child.node, err)
        }
        ReaderTag::Uniq => {
            crate::shell::builtins::sort_uniq::Uniq::on_io_reader_done(interp, child.node, err)
        }
        ReaderTag::Cut => {
            crate::shell::builtins::cut::Cut::on_io_reader_done(interp, child.node, err)
        }
    })
}
