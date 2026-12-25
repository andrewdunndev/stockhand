//! The cloud behind a site: what its answers mean, and when the site asks it nothing.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::cache::sha256;
use crate::{Outside, Result, lock};

/// Milliseconds for which the site asks nothing. Then one request tries, and the others wait for as long again.
const PAUSE: i64 = 60_000;
/// So many bad answers, or late lookups, and the cloud is away.
const IN_A_ROW: u32 = 3;
/// What the Worker says to a stranger.
const REALM: &str = r#"Basic realm="stockhand""#;

/// One request to the cloud. It has a login, so it is not for the log.
pub struct Ask<'a, S> {
    pub project: &'a str,
    /// `ac` or `cas`.
    pub kind: &'a str,
    pub hash: &'a str,
    /// The Authorization header of whoever asks the site.
    pub login: &'a str,
    /// The size and the bytes of an upload. Without them it is a lookup.
    pub upload: Option<(u64, S)>,
}

pub struct Reply<S> {
    pub status: u16,
    /// `X-Stockhand-Epoch`. The Worker sends it with every answer to a valid login, and nobody else does.
    pub epoch: Option<String>,
    /// `WWW-Authenticate`.
    pub realm: Option<String>,
    /// `X-Stockhand-Outcome`, `-Writer` and `-Confirmed`, or ''.
    pub outcome: String,
    pub writer: String,
    pub confirmed: String,
    /// Not read yet if the status is 200.
    pub body: S,
    /// The text of any other answer.
    pub words: String,
}

pub trait Upstream {
    type Body;
    /// Sends one request, once. Fails if no whole head came back in time. Follows no redirect.
    async fn send(&self, ask: Ask<'_, Self::Body>) -> Result<Reply<Self::Body>>;
    /// The same bytes. But it fails, and notes why, if there are fewer or more, or if they take far too long.
    fn bounded(&self, body: Self::Body, least: u64, most: u64) -> (Self::Body, Flaw);
}

/// What was wrong with the bytes that the cloud gave, if anything. The store that read them cannot tell its own errors
/// from the cloud's.
#[derive(Clone, Default)]
pub struct Flaw(Arc<Mutex<Option<String>>>);
impl Flaw {
    pub fn note(&self, why: String) {
        lock(&self.0).get_or_insert(why);
    }
    pub fn take(&self) -> Option<String> {
        lock(&self.0).take()
    }
}

/// What a usable answer says.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Meaning {
    /// The cloud has it.
    Good,
    Missing,
    /// No more requests of this kind for this name.
    Spent,
    /// The login is not valid there: the settings or the clocks differ, or a job's token has ended.
    Stranger,
    /// The login may not upload there: the farm or the rules differ.
    ReadOnly,
    /// The upload itself is at fault.
    Refused,
    /// Cloudflare refused the upload before the Worker saw it.
    TooLarge,
}

/// None for a bad answer: whoever gave it, it says nothing about the cache.
pub fn meaning<S>(upload: bool, reply: &Reply<S>) -> Option<Meaning> {
    let ours = reply.epoch.as_ref().is_some_and(|epoch| !epoch.is_empty());
    match reply.status {
        200 if ours => Some(Meaning::Good),
        404 if ours && !upload => Some(Meaning::Missing),
        507 if ours => Some(Meaning::Spent),
        401 if reply.realm.as_deref() == Some(REALM) => Some(Meaning::Stranger),
        403 if ours && upload => Some(Meaning::ReadOnly),
        400 | 409 | 413 if ours && upload => Some(Meaning::Refused),
        413 if upload => Some(Meaning::TooLarge),
        _ => None,
    }
}

/// How a request to the cloud ended.
pub enum Said<S> {
    Answer(Meaning, Reply<S>),
    /// There was no usable answer, and this is why.
    Bad(String),
    /// Nothing was sent, since the cloud is away.
    Away,
    /// Nothing was sent, since the cloud has just refused such a request with this status and these words.
    Paused(u16, String),
}

pub struct Cloud<U> {
    upstream: U,
    trouble: Mutex<Trouble>,
}

#[derive(Default)]
struct Trouble {
    /// Bad answers in a row, and lookups in a row that ran out of time.
    bad: u32,
    late: u32,
    /// Since when the cloud is away, or was tried last.
    away: Option<i64>,
    refusals: HashMap<Whose, Refusal>,
}

/// Whose requests of one kind the cloud has refused.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Whose {
    project: String,
    name: Name,
    upload: bool,
}
#[derive(Clone, PartialEq, Eq, Hash)]
enum Name {
    /// Whose day the requests count in.
    Who(String),
    /// The hash of a login.
    Login(String),
}

struct Refusal {
    /// When it came, or was tried last.
    since: i64,
    status: u16,
    words: String,
}

/// The right to send one request.
#[derive(Default)]
struct Turn {
    /// It tries whether the cloud is back.
    tries: bool,
    /// The refusals that it tries again.
    again: Vec<Whose>,
}

fn waits(since: i64, now: i64) -> bool {
    // Not if the clock has gone back.
    (0..PAUSE).contains(&(now - since))
}

impl<U: Upstream> Cloud<U> {
    pub fn new(upstream: U) -> Self {
        Cloud {
            upstream,
            trouble: Mutex::default(),
        }
    }

    /// Sends a request unless the cloud is away or has just refused its like. `who` is whose day it counts in.
    pub async fn ask(&self, who: &str, ask: Ask<'_, U::Body>, out: &impl Outside) -> Said<U::Body> {
        let upload = ask.upload.is_some();
        let whose = |name, upload| Whose {
            project: ask.project.into(),
            name,
            upload,
        };
        let person = whose(Name::Who(who.into()), upload);
        let login = |upload| whose(Name::Login(sha256(ask.login.as_bytes())), upload);
        let (mine, other) = (login(upload), login(!upload));

        let turn = match lock(&self.trouble).begin(&[&person, &mine], out.now()) {
            Ok(turn) => turn,
            Err(None) => return Said::Away,
            Err(Some((status, words))) => return Said::Paused(status, words),
        };
        let sent = self.upstream.send(ask).await;
        let mut trouble = lock(&self.trouble);
        let now = out.now();
        let (meaning, mut reply) = match sent.map(|reply| (meaning(upload, &reply), reply)) {
            Ok((Some(meaning), reply)) => (meaning, reply),
            Ok((None, reply)) => {
                trouble.bad(now);
                return Said::Bad(format!("it answered {}, and not as the cache does", reply.status));
            }
            Err(error) => {
                trouble.bad(now);
                return Said::Bad(error.0);
            }
        };
        match meaning {
            // This says nothing about the Worker.
            Meaning::TooLarge => reply.words = "the cloud takes no file this large".into(),
            _ => trouble.good(&turn),
        }
        let refused = match meaning {
            Meaning::Spent => vec![person],
            Meaning::Stranger => vec![mine, other],
            Meaning::ReadOnly => vec![mine],
            Meaning::Good | Meaning::Missing => {
                trouble.refusals.retain(|whose, _| !turn.again.contains(whose));
                vec![]
            }
            Meaning::Refused | Meaning::TooLarge => vec![],
        };
        for whose in refused {
            trouble.refuse(whose, reply.status, &reply.words, now);
        }
        Said::Answer(meaning, reply)
    }

    /// See `Upstream::bounded`. A flaw does not count by itself: `broken` does that.
    pub fn bounded(&self, body: U::Body, least: u64, most: u64) -> (U::Body, Flaw) {
        self.upstream.bounded(body, least, most)
    }

    /// Notes that the bytes of an answer were too few, too many or wrong. It is a bad answer after all.
    pub fn broken(&self, out: &impl Outside) {
        lock(&self.trouble).bad(out.now());
    }

    /// Whether a request would not be sent, whoever asks.
    pub fn is_away(&self, out: &impl Outside) -> bool {
        lock(&self.trouble).away.is_some_and(|since| waits(since, out.now()))
    }

    /// Notes whether a lookup had its answer in time. A cloud that only trickles gives no bad answer.
    pub fn looked_up(&self, in_time: bool, out: &impl Outside) {
        let mut trouble = lock(&self.trouble);
        trouble.late = if in_time { 0 } else { trouble.late + 1 };
        if trouble.late >= IN_A_ROW {
            trouble.leave(out.now());
        }
    }
}

impl Trouble {
    /// May a request of any of these be sent? If not, the refusal that stands in its way, or None if the cloud is away.
    fn begin(&mut self, all: &[&Whose], now: i64) -> std::result::Result<Turn, Option<(u16, String)>> {
        let refusals = all.iter().filter_map(|whose| self.refusals.get(whose));
        if let Some(refusal) = refusals.into_iter().find(|refusal| waits(refusal.since, now)) {
            return Err(Some((refusal.status, refusal.words.clone())));
        }
        if self.away.is_some_and(|since| waits(since, now)) {
            return Err(None);
        }
        // This one tries, and the others wait for another minute, or until it has an answer.
        let mut turn = Turn::default();
        if let Some(since) = &mut self.away {
            *since = now;
            turn.tries = true;
        }
        for whose in all {
            if let Some(refusal) = self.refusals.get_mut(whose) {
                refusal.since = now;
                turn.again.push((*whose).clone());
            }
        }
        Ok(turn)
    }

    fn good(&mut self, turn: &Turn) {
        self.bad = 0;
        // An answer to an older request does not count: the cloud may give single answers in time, but no whole lookup.
        if turn.tries {
            self.away = None;
        }
    }

    fn bad(&mut self, now: i64) {
        self.bad += 1;
        if self.bad >= IN_A_ROW {
            self.leave(now);
        }
    }

    fn leave(&mut self, now: i64) {
        self.away.get_or_insert(now);
    }

    fn refuse(&mut self, whose: Whose, status: u16, words: &str, now: i64) {
        // Each job has a login of its own, so old ones must go.
        self.refusals.retain(|_, refusal| now - refusal.since < 60 * PAUSE);
        let words = words.into();
        self.refusals.insert(
            whose,
            Refusal {
                since: now,
                status,
                words,
            },
        );
    }
}
