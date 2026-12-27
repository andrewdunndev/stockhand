use std::convert::Infallible;
use std::io::{self, ErrorKind};
use std::pin::{Pin, pin};
use std::sync::Arc;
use std::task::{Context, Poll, ready};
use std::time::Duration;

use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Frame, Incoming, SizeHint};
use hyper::header::{AUTHORIZATION, CONTENT_LENGTH, HeaderName, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use stockhand_core::Outside;
use stockhand_core::app::{Head, Served, Site, serve};
use stockhand_core::cache::Body as Content;
use stockhand_core::identity::Identify;
use stockhand_core::lookup::Behind;
use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf, copy, sink};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::time::{Sleep, sleep, timeout};
use tokio_util::io::StreamReader;
use tokio_util::sync::CancellationToken;

use crate::database::Shared;
use crate::files::{BUFFER, Body, Files};

/// More wait in the kernel's queue.
const CONNECTIONS: usize = 512;
/// For the next request's head. Longer than a proxy keeps an idle connection: an upload on one that was just closed is
/// lost.
const IDLE: Duration = Duration::from_secs(180);
/// For the next piece of a request's body.
const PIECE: Duration = Duration::from_secs(30);
/// What is read of a body that nobody wants. A client that is still sending may never see its answer, and sends all of it
/// again.
const UNWANTED: u64 = 2_000_000_000;
/// For what still runs at a stop. Podman kills after 10 s.
const LAST: Duration = Duration::from_secs(8);

pub type Answer = Response<UnsyncBoxBody<Bytes, io::Error>>;

/// Serves until `stop`, and then finishes what runs. Each request runs in a task of its own: it goes on when its client
/// hangs up, and a panic costs only that request.
pub async fn listen<F>(
    listener: TcpListener,
    out: impl Outside + Clone + Send + Sync + 'static,
    stop: CancellationToken,
    answer: impl Fn(Request<Incoming>) -> F + Clone + Send + 'static,
) where
    F: Future<Output = Answer> + Send + 'static,
{
    let mut http = http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(IDLE)
        .max_buf_size(2 * BUFFER);
    let connections = Arc::new(Semaphore::new(CONNECTIONS));
    let next = async || {
        let place = Arc::clone(&connections).acquire_owned().await;
        (place, listener.accept().await)
    };
    while let Some((place, accepted)) = stop.run_until_cancelled(next()).await {
        let stream = match accepted {
            Ok((stream, _)) => stream,
            Err(error) => {
                let line = json!({ "kind": "server", "error": error.to_string() });
                out.log(true, &line.to_string());
                // It may be out of files, and would fail again at once.
                sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let (out, answer, stop) = (out.clone(), answer.clone(), stop.clone());
        let place = Arc::new(place);
        let service = service_fn(move |request| {
            let (answer, place) = (answer(request), Arc::clone(&place));
            let task = tokio::spawn(async move {
                // Also when the connection has gone.
                let _place = place;
                answer.await
            });
            let out = out.clone();
            async move {
                let answer = task.await.unwrap_or_else(|panic| {
                    let line = json!({ "kind": "server", "error": panic.to_string() });
                    out.log(true, &line.to_string());
                    text(
                        503,
                        "the cache failed on this request, the reason is in the cache's log\n",
                    )
                });
                Ok::<_, Infallible>(answer)
            }
        });
        let connection = http.serve_connection(TokioIo::new(stream), service);
        tokio::spawn(async move {
            let mut connection = pin!(connection);
            // It ends in an error when the client breaks it off, which is no news.
            if stop.run_until_cancelled(connection.as_mut()).await.is_none() {
                connection.as_mut().graceful_shutdown();
                let _ = connection.await;
            }
        });
    }
    // Nobody may connect any more, and all places are free when nothing runs.
    drop(listener);
    let _ = timeout(LAST, connections.acquire_many(CONNECTIONS as u32)).await;
}

/// Lets the core answer one request. `look` sees the answer first.
pub async fn respond<O: Outside>(
    site: &Site<Shared, Files>,
    cloud: &impl Behind<Shared, Files, O>,
    who: &impl Identify,
    out: &O,
    request: Request<Incoming>,
    look: impl FnOnce(&Served<Body>),
) -> Answer {
    let (parts, incoming) = request.into_parts();
    let header = |name: HeaderName| {
        // As one text if it was sent twice, which then is no login and no number.
        let values = parts.headers.get_all(name).iter().map(HeaderValue::to_str);
        let values: Vec<&str> = values.collect::<Result<_, _>>().ok()?;
        (!values.is_empty()).then(|| values.join(", "))
    };
    let (login, length) = (header(AUTHORIZATION), header(CONTENT_LENGTH));
    let head = Head {
        method: parts.method.as_str(),
        path: parts.uri.path(),
        login: login.as_deref(),
        length: length.as_deref(),
    };
    let mut body = patient(incoming, PIECE);
    let served = serve(site, cloud, head, &mut body, who, out).await;
    look(&served);
    // An error only means that the client has gone.
    let _ = copy(&mut body.take(UNWANTED), &mut sink()).await;

    let body = match served.body {
        None => whole(vec![]),
        Some(Content::Bytes(bytes)) => whole(bytes),
        Some(Content::Stream(size, body)) => Reading::new(size as u64, body).boxed_unsync(),
    };
    let mut answer = Response::new(body);
    *answer.status_mut() = status(served.status);
    for (name, value) in served.headers {
        if let (Ok(name), Ok(value)) = (name.parse::<HeaderName>(), value.parse()) {
            answer.headers_mut().insert(name, value);
        }
    }
    answer
}

pub fn text(code: u16, text: impl Into<String>) -> Answer {
    let mut answer = Response::new(whole(text.into().into()));
    *answer.status_mut() = status(code);
    answer
}
fn status(code: u16) -> StatusCode {
    StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}
pub fn whole(bytes: Vec<u8>) -> UnsyncBoxBody<Bytes, io::Error> {
    Full::from(bytes).map_err(|never| match never {}).boxed_unsync()
}

/// What comes over the network, as a stream that fails if its next piece takes longer than `piece`.
pub fn patient(incoming: Incoming, piece: Duration) -> Body {
    Box::new(Patient {
        body: StreamReader::new(incoming.map_err(io::Error::other).into_data_stream()),
        piece,
        end: None,
    })
}

struct Patient<R> {
    body: R,
    piece: Duration,
    /// Runs while a piece is waited for.
    end: Option<Pin<Box<Sleep>>>,
}
impl<R: AsyncRead + Unpin> AsyncRead for Patient<R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if let Poll::Ready(read) = Pin::new(&mut self.body).poll_read(cx, buffer) {
            self.end = None;
            return Poll::Ready(read);
        }
        let piece = self.piece;
        let end = self.end.get_or_insert_with(|| Box::pin(sleep(piece)));
        ready!(end.as_mut().poll(cx));
        Poll::Ready(Err(ErrorKind::TimedOut.into()))
    }
}

/// A stream as the body of a message. Its size is known, so the message has a Content-Length.
pub struct Reading {
    body: Body,
    left: u64,
    buffer: Vec<u8>,
}
impl Reading {
    pub fn new(size: u64, body: Body) -> Self {
        let buffer = vec![0; BUFFER];
        Reading {
            body,
            left: size,
            buffer,
        }
    }
}
impl hyper::body::Body for Reading {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let Reading { body, left, buffer } = &mut *self;
        if *left == 0 {
            return Poll::Ready(None);
        }
        let mut piece = ReadBuf::new(buffer);
        ready!(Pin::new(body).poll_read(cx, &mut piece))?;
        let piece = Bytes::copy_from_slice(piece.filled());
        if piece.is_empty() {
            return Poll::Ready(Some(Err(ErrorKind::UnexpectedEof.into())));
        }
        *left = left.saturating_sub(piece.len() as u64);
        Poll::Ready(Some(Ok(Frame::data(piece))))
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.left)
    }
}
