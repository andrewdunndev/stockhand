use std::error::Error as StdError;
use std::io::{self, ErrorKind};
use std::pin::{Pin, pin};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use http_body_util::BodyExt;
use http_body_util::combinators::UnsyncBoxBody;
use hyper::body::{Bytes, Frame, SizeHint};
use hyper::header::{AUTHORIZATION, HeaderValue, USER_AGENT, WWW_AUTHENTICATE};
use hyper::{Method, Request};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::{TokioExecutor, TokioTimer};
use stockhand_core::upstream::{Ask, Failure, Flaw, Reply, Upstream};
use stockhand_core::{Error, Result, failed, lock};
use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf};
use tokio::time::{Instant, Sleep, sleep, timeout};

use crate::files::{BUFFER, Body};
use crate::outside::cryptography;
use crate::server::{Reading, patient, whole};

/// For the head of an answer, the connection included.
const HEAD: Duration = Duration::from_secs(5);
/// For the next piece of an answer's body, and for all of a refusal's text.
const PIECE: Duration = Duration::from_secs(10);
/// For the cloud to take the next piece of an upload, and after the last one for its answer. What was sent may still
/// be on a slow line, and the Worker answers only when all of it is stored.
const UPLOAD: Duration = Duration::from_secs(30);
/// For a connection that nobody uses.
const IDLE: Duration = Duration::from_secs(30);
/// What is read of a refusal's text.
const WORDS: u64 = 4096;
/// For all bytes of an answer: so many seconds, and one more for each `PACE` bytes. A cloud that trickles must not hold
/// a place for ever.
const WHOLE: u64 = 60;
pub const PACE: u64 = 32 * 1024;
/// So much of an upload may still lie in the buffers of this machine. A cloud that takes nothing leaves it there.
const UNSENT: u64 = 512 * 1024;
const AGENT: &str = concat!("stockhand/", env!("CARGO_PKG_VERSION"));

/// The secret value of the `x-door` header, for a rule in front of the cloud. Its `Debug` text does not show it.
#[derive(Debug)]
pub struct Door(HeaderValue);

impl Door {
    pub fn read(path: &str) -> Result<Self> {
        let wrong = |what: &str| Error(format!("the door value in {path} {what}"));
        let text = std::fs::read_to_string(path).map_err(|error| wrong(&format!("cannot be read: {error}")))?;
        let value = text.trim();
        if value.is_empty() {
            return Err(wrong(
                "is empty, write the value of the rule in front of the cloud into it",
            ));
        }
        if value.len() > 200 || !value.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(wrong(
                "must be at most 200 ASCII characters on one line and without spaces",
            ));
        }
        Ok(Door(secret(value)?))
    }
}

fn secret(text: &str) -> Result<HeaderValue> {
    // The error does not show the text.
    let mut value = HeaderValue::from_str(text).map_err(failed)?;
    value.set_sensitive(true);
    Ok(value)
}

type Sent = UnsyncBoxBody<Bytes, io::Error>;

/// Asks the cloud over HTTP/1.1. It knows no proxy, and only authorities that browsers know too.
pub struct Http {
    client: Client<HttpsConnector<HttpConnector>, Sent>,
    /// Without a slash at its end.
    address: String,
    door: Option<Door>,
    moved: Arc<AtomicU64>,
}

impl Http {
    /// Only a test gives an address that begins with http.
    pub fn new(address: &str, door: Option<Door>) -> Result<Self> {
        let mut tcp = HttpConnector::new();
        tcp.enforce_http(false);
        tcp.set_nodelay(true);
        let tls = HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(cryptography())
            .map_err(failed)?
            .https_or_http()
            .enable_http1()
            .wrap_connector(tcp);
        let client = Client::builder(TokioExecutor::new())
            .pool_idle_timeout(IDLE)
            .pool_timer(TokioTimer::new())
            // By itself it would hold over 400 KB of each upload.
            .http1_max_buf_size(BUFFER)
            .build(tls);
        Ok(Http {
            client,
            address: address.trim_end_matches('/').into(),
            door,
            moved: Arc::default(),
        })
    }

    /// Counts the bytes that the cloud has given and taken: of all results and files that have come, and of uploads.
    pub fn moved(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.moved)
    }
}

impl Upstream for Http {
    type Body = Body;

    async fn send(&self, ask: Ask<'_, Body>) -> std::result::Result<Reply<Body>, Failure> {
        let Ask {
            project, kind, hash, ..
        } = ask;
        let mut request = Request::builder()
            .uri(format!("{}/{project}/{kind}/{hash}", self.address))
            .header(USER_AGENT, AGENT)
            .header(AUTHORIZATION, secret(ask.login)?);
        if let Some(Door(value)) = &self.door {
            request = request.header("x-door", value);
        }
        let turn = Arc::new(Mutex::new(Turn {
            cloud: Some((Instant::now(), HEAD)),
            client: None,
            sent: 0,
        }));
        let request = match ask.upload {
            None => request.body(whole(vec![])),
            Some((size, body)) => {
                let (body, turn, moved) = (Reading::new(size, body), Arc::clone(&turn), self.moved());
                let sending = Sending { body, turn, moved };
                request.method(Method::PUT).body(sending.boxed_unsync())
            }
        };
        let mut sent = pin!(self.client.request(request.map_err(failed)?));
        let answer = loop {
            let left = lock(&turn)
                .cloud
                .map_or(HEAD, |(since, limit)| limit.saturating_sub(since.elapsed()));
            if left.is_zero() {
                return Err(Failure::Cloud("it did not answer in time".into()));
            }
            // Its turn may have begun anew meanwhile.
            if let Ok(answer) = timeout(left, sent.as_mut()).await {
                break answer.map_err(|error| match lock(&turn).client.take() {
                    Some(why) => Failure::Client(why),
                    None => Failure::Cloud(reasons(&error)),
                })?;
            }
        };

        let (head, body) = answer.into_parts();
        let header = |name: &str| {
            let value = head.headers.get(name)?;
            Some(value.to_str().ok()?.to_string())
        };
        let status = head.status.as_u16();
        if status == 200 {
            // It has taken the rest too.
            self.moved.fetch_add(lock(&turn).sent.min(UNSENT), Relaxed);
        }
        let mut body = patient(body, PIECE);
        let mut words = vec![];
        if status != 200 {
            let mut some = (&mut body).take(WORDS);
            // One that trickles must not take for ever.
            let read = timeout(PIECE, some.read_to_end(&mut words)).await;
            let read = read.unwrap_or_else(|_| Err(ErrorKind::TimedOut.into()));
            read.map_err(|error| Error(format!("its answer {status} broke off: {error}")))?;
        }
        Ok(Reply {
            status,
            epoch: header("x-stockhand-epoch"),
            realm: header(WWW_AUTHENTICATE.as_str()),
            outcome: header("x-stockhand-outcome").unwrap_or_default(),
            writer: header("x-stockhand-writer").unwrap_or_default(),
            confirmed: header("x-stockhand-confirmed").unwrap_or_default(),
            body,
            words: String::from_utf8_lossy(&words).trim_end().into(),
        })
    }

    fn whole(&self, bytes: Vec<u8>) -> Body {
        Box::new(io::Cursor::new(bytes))
    }

    fn bounded(&self, body: Body, least: u64, most: u64) -> (Body, Flaw) {
        let flaw = Flaw::default();
        let end = Box::pin(sleep(Duration::from_secs(WHOLE + most / PACE)));
        let bounded = Bounded {
            body,
            count: 0,
            least,
            most,
            end,
            flaw: flaw.clone(),
            moved: self.moved(),
        };
        (Box::new(bounded), flaw)
    }
}

/// The bytes of an answer. It fails if they are not as many as they must be.
struct Bounded {
    body: Body,
    /// What has come.
    count: u64,
    least: u64,
    most: u64,
    end: Pin<Box<Sleep>>,
    flaw: Flaw,
    moved: Arc<AtomicU64>,
}
impl AsyncRead for Bounded {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let before = buffer.filled().len();
        let wrong = match Pin::new(&mut self.body).poll_read(cx, buffer) {
            // Only here, or a slow disk would count as a slow cloud.
            Poll::Pending => match self.end.as_mut().poll(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(()) => "the bytes came too slowly".into(),
            },
            Poll::Ready(Err(error)) => format!("the bytes broke off: {error}"),
            Poll::Ready(Ok(())) => {
                let length = (buffer.filled().len() - before) as u64;
                self.count += length;
                self.moved.fetch_add(length, Relaxed);
                if self.count > self.most {
                    format!("more than {} bytes", self.most)
                } else if length == 0 && self.count < self.least {
                    format!("{} bytes and not {}", self.count, self.least)
                } else {
                    return Poll::Ready(Ok(()));
                }
            }
        };
        // A read that fails gives no bytes.
        buffer.set_filled(before);
        self.flaw.note(wrong.clone());
        Poll::Ready(Err(io::Error::other(wrong)))
    }
}

/// An error with those below it. Alone, the client's says only at what it failed.
fn reasons(error: &dyn StdError) -> String {
    let (mut text, mut below) = (error.to_string(), error.source());
    while let Some(error) = below {
        text += &format!(": {error}");
        below = error.source();
    }
    text
}

/// Whom a request waits for.
struct Turn {
    /// Since when the cloud is to act, and how long it may take. None while the uploading client is waited for, which has a
    /// limit of its own.
    cloud: Option<(Instant, Duration)>,
    /// Why the client's bytes have ended too early.
    client: Option<String>,
    /// The bytes of the upload that have left for the cloud.
    sent: u64,
}

/// The body of an upload. It notes whose turn it is.
struct Sending {
    body: Reading,
    turn: Arc<Mutex<Turn>>,
    moved: Arc<AtomicU64>,
}
impl hyper::body::Body for Sending {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let polled = Pin::new(&mut self.body).poll_frame(cx);
        let mut turn = lock(&self.turn);
        turn.cloud = polled.is_ready().then(|| (Instant::now(), UPLOAD));
        match &polled {
            Poll::Ready(Some(Err(error))) => turn.client = Some(error.to_string()),
            Poll::Ready(Some(Ok(frame))) => {
                let before = turn.sent.saturating_sub(UNSENT);
                turn.sent += frame.data_ref().map_or(0, Bytes::len) as u64;
                self.moved.fetch_add(turn.sent.saturating_sub(UNSENT) - before, Relaxed);
            }
            _ => {}
        }
        drop(turn);
        polled
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}
