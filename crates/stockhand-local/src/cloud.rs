use std::error::Error as StdError;
use std::io;
use std::pin::{Pin, pin};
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
use stockhand_core::upstream::{Ask, Reply, Upstream};
use stockhand_core::{Error, Result, failed, lock};
use tokio::io::AsyncReadExt;
use tokio::time::{Instant, timeout};

use crate::files::Body;
use crate::outside::cryptography;
use crate::server::{Reading, patient, whole};

/// For the head of an answer, the connection included.
const HEAD: Duration = Duration::from_secs(5);
/// For the next piece of an answer's body.
const PIECE: Duration = Duration::from_secs(10);
/// For the cloud to take the next piece of an upload, and after the last one for its answer. What was sent may still
/// be on a slow line, and the Worker answers only when all of it is stored.
const UPLOAD: Duration = Duration::from_secs(30);
/// For a connection that nobody uses.
const IDLE: Duration = Duration::from_secs(30);
/// What is read of a refusal's text.
const WORDS: u64 = 4096;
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
            .build(tls);
        Ok(Http {
            client,
            address: address.trim_end_matches('/').into(),
            door,
        })
    }
}

impl Upstream for Http {
    type Body = Body;

    async fn send(&self, ask: Ask<'_, Body>) -> Result<Reply<Body>> {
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
        let turn = Arc::new(Mutex::new(Some((Instant::now(), HEAD))));
        let request = match ask.upload {
            None => request.body(whole(vec![])),
            Some((size, body)) => {
                let (body, turn) = (Reading::new(size, body), Arc::clone(&turn));
                request.method(Method::PUT).body(Sending { body, turn }.boxed_unsync())
            }
        };
        let mut sent = pin!(self.client.request(request.map_err(failed)?));
        let answer = loop {
            let left = lock(&turn).map_or(HEAD, |(since, limit)| limit.saturating_sub(since.elapsed()));
            if left.is_zero() {
                return Err(Error("it did not answer in time".into()));
            }
            // Its turn may have begun anew meanwhile.
            if let Ok(answer) = timeout(left, sent.as_mut()).await {
                break answer.map_err(|error| Error(reasons(&error)))?;
            }
        };

        let (head, body) = answer.into_parts();
        let header = |name: &str| {
            let value = head.headers.get(name)?;
            Some(value.to_str().ok()?.to_string())
        };
        let status = head.status.as_u16();
        let mut body = patient(body, PIECE);
        let mut words = vec![];
        if status != 200 {
            let read = (&mut body).take(WORDS).read_to_end(&mut words).await;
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

/// Since when the cloud is to act, and how long it may take. None while the uploading client is waited for, which has a
/// limit of its own.
type Turn = Arc<Mutex<Option<(Instant, Duration)>>>;

/// The body of an upload. It notes whose turn it is.
struct Sending {
    body: Reading,
    turn: Turn,
}
impl hyper::body::Body for Sending {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let polled = Pin::new(&mut self.body).poll_frame(cx);
        *lock(&self.turn) = polled.is_ready().then(|| (Instant::now(), UPLOAD));
        polled
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}
