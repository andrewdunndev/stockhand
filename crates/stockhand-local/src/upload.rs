//! An upload on its way to the cloud, and the copy of it that the site keeps. The copy sees each piece as the cloud reads
//! it, and it ends only when the cloud has all of it.

use std::future::poll_fn;
use std::io::{self, ErrorKind};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker, ready};
use std::time::Duration;

use stockhand_core::lock;
use stockhand_core::upstream::{Failure, Flaw};
use tokio::io::{AsyncRead, ReadBuf, empty};
use tokio::sync::mpsc::{Receiver, channel};
use tokio::time::{Instant, Sleep, sleep};
use tokio_util::sync::PollSender;

use crate::files::{BUFFER, Body};

/// So many pieces of the copy may wait for the disk, each of at most `BUFFER`.
const AHEAD: usize = 4;
/// So long in all may the disk hold up one upload. Then there is no copy, and the upload goes on.
pub const PATIENCE: Duration = Duration::from_secs(5);

/// The client's bytes. Without it there is no copy any more.
pub struct Upload(Arc<Mutex<Passing>>);

struct Passing {
    body: Body,
    /// What of the client's bytes is still to come.
    left: u64,
    copy: Option<Copying>,
    /// The disk has used up the patience.
    slow: bool,
    /// The cloud has answered and gets no more. Until then, whom to wake for that.
    answered: bool,
    waker: Option<Waker>,
}

struct Copying {
    /// An empty piece is the end.
    pieces: PollSender<Vec<u8>>,
    patience: Duration,
    /// Since when the disk is waited for, and until when.
    waiting: Option<(Instant, Pin<Box<Sleep>>)>,
}

impl Upload {
    /// Takes the client's body. Gives what the cloud reads, and what the site stores.
    pub fn new(size: u64, body: &mut Body) -> (Self, Body, Copied) {
        let (send, pieces) = channel(AHEAD);
        let passing = Passing {
            body: std::mem::replace(body, Box::new(empty())),
            left: size,
            copy: Some(Copying {
                pieces: PollSender::new(send),
                patience: PATIENCE,
                waiting: None,
            }),
            slow: false,
            answered: false,
            waker: None,
        };
        let copied = Copied {
            pieces,
            piece: io::Cursor::default(),
            ended: false,
            flaw: Flaw::default(),
        };
        let shared = Arc::new(Mutex::new(passing));
        (Upload(Arc::clone(&shared)), Box::new(Passed(shared)), copied)
    }

    /// The cloud has answered. If it did so early, it gets no more of the bytes.
    pub fn answered(&self) {
        let mut passing = lock(&self.0);
        passing.answered = true;
        if let Some(waker) = passing.waker.take() {
            waker.wake();
        }
    }

    /// The cloud has the file, so the copy may end. If it had it before, it has not read all: the copy gets the rest.
    /// Returns whether the disk was too slow.
    pub async fn keep(&self) -> bool {
        let mut buffer = vec![0; BUFFER];
        while self.lacks() {
            let read = poll_fn(|cx| {
                let mut piece = ReadBuf::new(&mut buffer);
                let read = ready!(lock(&self.0).poll_read(cx, &mut piece));
                Poll::Ready(read.is_ok() && !piece.filled().is_empty())
            });
            if !read.await {
                // The client has gone.
                lock(&self.0).copy = None;
                return false;
            }
        }
        poll_fn(|cx| lock(&self.0).poll_room(cx)).await;
        let mut passing = lock(&self.0);
        passing.give(vec![]);
        passing.slow
    }

    fn lacks(&self) -> bool {
        let passing = lock(&self.0);
        passing.copy.is_some() && passing.left > 0
    }

    /// Gives back what nobody has read.
    pub fn rest(self) -> Body {
        std::mem::replace(&mut lock(&self.0).body, Box::new(empty()))
    }
}
impl Drop for Upload {
    fn drop(&mut self) {
        // The connection to the cloud may still have its part.
        lock(&self.0).copy = None;
    }
}

impl Passing {
    fn poll_read(&mut self, cx: &mut Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        // First, so that the copy misses nothing.
        ready!(self.poll_room(cx));
        let before = buffer.filled().len();
        let read = ready!(Pin::new(&mut self.body).poll_read(cx, buffer));
        let piece = buffer.filled().get(before..).unwrap_or_default();
        self.left = self.left.saturating_sub(piece.len() as u64);
        if !piece.is_empty() {
            self.give(piece.to_vec());
        }
        Poll::Ready(read)
    }

    /// Waits until the copy can take a piece, or until it is given up.
    fn poll_room(&mut self, cx: &mut Context<'_>) -> Poll<()> {
        let Some(copy) = &mut self.copy else {
            return Poll::Ready(());
        };
        match copy.pieces.poll_reserve(cx) {
            Poll::Ready(Ok(())) => {
                if let Some((since, _)) = copy.waiting.take() {
                    copy.patience = copy.patience.saturating_sub(since.elapsed());
                }
                return Poll::Ready(());
            }
            // The site has it already, or cannot store it.
            Poll::Ready(Err(_)) => {}
            Poll::Pending => {
                let patience = copy.patience;
                let begin = || (Instant::now(), Box::pin(sleep(patience)));
                let (_, end) = copy.waiting.get_or_insert_with(begin);
                ready!(end.as_mut().poll(cx));
                self.slow = true;
            }
        }
        self.copy = None;
        Poll::Ready(())
    }

    fn give(&mut self, piece: Vec<u8>) {
        if let Some(copy) = &mut self.copy {
            // If the copy has ended, the next look for room finds out.
            let _ = copy.pieces.send_item(piece);
        }
    }
}

/// What the cloud reads.
struct Passed(Arc<Mutex<Passing>>);
impl AsyncRead for Passed {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let mut passing = lock(&self.0);
        if passing.answered {
            return Poll::Ready(Err(ErrorKind::BrokenPipe.into()));
        }
        let read = passing.poll_read(cx, buffer);
        if read.is_pending() {
            passing.waker = Some(cx.waker().clone());
        }
        read
    }
}

/// What the site stores.
pub struct Copied {
    pieces: Receiver<Vec<u8>>,
    piece: io::Cursor<Vec<u8>>,
    ended: bool,
    flaw: Flaw,
}
impl Copied {
    /// Waits for the first byte. Returns whether there is anything to store: nothing may have been sent.
    pub async fn begins(&mut self) -> bool {
        self.ended || poll_fn(|cx| self.poll_piece(cx)).await.is_ok()
    }
    /// Notes that the copy was given up.
    pub fn flaw(&self) -> Flaw {
        self.flaw.clone()
    }

    fn poll_piece(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let Some(piece) = ready!(self.pieces.poll_recv(cx)) else {
            self.flaw.note(Failure::Client("the upload has no copy".into()));
            return Poll::Ready(Err(ErrorKind::UnexpectedEof.into()));
        };
        self.ended = piece.is_empty();
        self.piece = io::Cursor::new(piece);
        Poll::Ready(Ok(()))
    }
}
impl AsyncRead for Copied {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let given = self.piece.position() == self.piece.get_ref().len() as u64;
        if given && !self.ended {
            ready!(self.poll_piece(cx))?;
        }
        Pin::new(&mut self.piece).poll_read(cx, buffer)
    }
}
