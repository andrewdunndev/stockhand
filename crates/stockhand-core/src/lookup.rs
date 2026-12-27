//! Lookups of a site. It serves a result only from its own store, and before that it makes the store right: it asks the
//! cloud about each result once a day, and gets one that it lacks with all its files.
//!
//! The shell runs `question` and `fill` in tasks of their own, one for each result at a time.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use serde_json::{Value as Json, json};

use crate::cache::{
    Answer, Body, Counts, Fault, MAX_FILES, MAX_RESULT, MAX_TREE, Names, Project, Visit, batch, closed, count,
    count_rows, epoch, get_result, limits, look, not_stored, open_trees, put_file, put_result, run,
};
pub use crate::result::Digest;
use crate::result::{Malformed, Read, read_result};
use crate::sql::sql;
use crate::upstream::{Ask, Cloud, Failure, Meaning, Reply, Said, Upstream};
use crate::{Blobs, Db, Error, Outside, Result, Stmt, lock};

/// Milliseconds after which a site asks the cloud whether the epoch is still the same.
const HEARD: i64 = 5 * 60_000;
/// Milliseconds for which a miss is remembered, and for which a site without room asks for nothing that it lacks.
const PAUSE: i64 = 60_000;
/// Days after its last confirmation for which a result is served while the cloud does not answer.
const HELD: i64 = 7;
const MAX_MISSES: usize = 100_000;

/// Who answers lookups and takes uploads: the program's own store alone, as it stands here, or a site, which looks to its
/// cloud first. `login` is what `login` has made of the Authorization header, and who uploads may write.
pub trait Behind<D: Db, B: Blobs, O: Outside> {
    /// What is sent on of a login, or None to refuse it.
    fn login(&self, login: &str) -> Option<String> {
        Some(login.into())
    }
    async fn lookup(&self, visit: &mut Visit<'_, D, B, O>, hash: &str, _login: &str) -> Result<Answer<B::Body>> {
        get_result(visit, hash).await
    }
    /// May leave bytes of `body` unread.
    async fn put_file(
        &self,
        visit: &mut Visit<'_, D, B, O>,
        hash: &str,
        size: i64,
        body: &mut B::Body,
        _login: &str,
    ) -> Result<Answer<B::Body>> {
        put_file(visit, hash, size, body).await
    }
    async fn put_result(
        &self,
        visit: &mut Visit<'_, D, B, O>,
        hash: &str,
        body: Vec<u8>,
        _login: &str,
    ) -> Result<Answer<B::Body>> {
        put_result(visit, hash, &body).await
    }
    /// Adds an answered request to the month's count.
    async fn count(&self, visit: &Visit<'_, D, B, O>, add: Counts) {
        count(visit, add).await;
    }
    /// The epoch for the answer's header. None if the store does not tell it in time.
    async fn epoch(&self, visit: &Visit<'_, D, B, O>) -> Result<Option<String>> {
        epoch(visit).await.map(Some)
    }
}

impl<D: Db, B: Blobs, O: Outside> Behind<D, B, O> for () {}

impl<D: Db, B: Blobs, O: Outside, C: Behind<D, B, O>> Behind<D, B, O> for Option<C> {
    fn login(&self, login: &str) -> Option<String> {
        self.as_ref()
            .map_or_else(|| Some(login.into()), |cloud| cloud.login(login))
    }
    async fn lookup(&self, visit: &mut Visit<'_, D, B, O>, hash: &str, login: &str) -> Result<Answer<B::Body>> {
        match self {
            Some(cloud) => cloud.lookup(visit, hash, login).await,
            None => ().lookup(visit, hash, login).await,
        }
    }
    async fn put_file(
        &self,
        visit: &mut Visit<'_, D, B, O>,
        hash: &str,
        size: i64,
        body: &mut B::Body,
        login: &str,
    ) -> Result<Answer<B::Body>> {
        match self {
            Some(cloud) => cloud.put_file(visit, hash, size, body, login).await,
            None => ().put_file(visit, hash, size, body, login).await,
        }
    }
    async fn put_result(
        &self,
        visit: &mut Visit<'_, D, B, O>,
        hash: &str,
        body: Vec<u8>,
        login: &str,
    ) -> Result<Answer<B::Body>> {
        match self {
            Some(cloud) => cloud.put_result(visit, hash, body, login).await,
            None => ().put_result(visit, hash, body, login).await,
        }
    }
    async fn count(&self, visit: &Visit<'_, D, B, O>, add: Counts) {
        match self {
            Some(cloud) => cloud.count(visit, add).await,
            None => ().count(visit, add).await,
        }
    }
    async fn epoch(&self, visit: &Visit<'_, D, B, O>) -> Result<Option<String>> {
        match self {
            Some(cloud) => cloud.epoch(visit).await,
            None => ().epoch(visit).await,
        }
    }
}

/// A lookup or an upload that can outlive its client. It has a login, so it is not for the log.
pub struct Lookup<D, B, O> {
    pub(crate) project: Project<D, B>,
    pub(crate) hash: String,
    login: String,
    pub(crate) who: String,
    max_requests_day: Option<i64>,
    max_rows_day: Option<i64>,
    pub(crate) out: O,
}

impl<D: Clone, B: Clone, O: Clone> Lookup<D, B, O> {
    pub fn new(p: &Visit<'_, D, B, O>, hash: &str, login: &str) -> Self {
        Lookup {
            project: p.project.clone(),
            hash: hash.into(),
            login: login.into(),
            who: p.who.clone(),
            max_requests_day: p.max_requests_day,
            max_rows_day: p.max_rows_day,
            out: p.out.clone(),
        }
    }
}

impl<D, B, O> Lookup<D, B, O> {
    /// What it stores is not the word of whoever asks, so it names no writer.
    pub fn visit(&self) -> Visit<'_, D, B, O> {
        Visit {
            project: &self.project,
            who: self.who.clone(),
            writer: String::new(),
            max_requests_day: self.max_requests_day,
            max_rows_day: self.max_rows_day,
            out: &self.out,
            seen: None,
            late: false,
        }
    }

    pub(crate) fn ask<'a, S>(&'a self, kind: &'a str, hash: &'a str) -> Ask<'a, S> {
        Ask {
            project: &self.project.name,
            kind,
            hash,
            login: &self.login,
            upload: None,
        }
    }

    fn key(&self) -> Key {
        (self.project.name.clone(), self.hash.clone())
    }
}

/// How a lookup is to be answered.
pub enum Ready {
    /// With the stored result, if the cloud has confirmed it on this day or later.
    Good(i64),
    /// With a miss: the cloud has just said so.
    Missing,
    /// With a miss: the site has no room to store it.
    Closed,
    /// The cloud gave no usable answer, or none in time. What it confirmed lately will do.
    Unsure,
    /// The cloud does not take the login, and these are its words.
    Stranger(String),
}

pub enum Next {
    Answer(Ready),
    /// The cloud must be asked. If the epoch has not been heard lately, one asks and the others wait for that.
    Ask {
        heard: bool,
    },
}

/// What a lookup finds before anyone is asked.
pub struct Look {
    pub next: Next,
    /// Today.
    pub day: i64,
    /// How often the epoch has changed.
    changes: i64,
}

/// How a question to the cloud ended, or the fetching of a file.
#[derive(Clone)]
pub enum Outcome {
    /// The store says now what the cloud says.
    Settled,
    /// There is no usable answer, or not all of it could be stored.
    Unsure,
    /// The cloud refused whoever asked. Another may ask. If the asker is to hear the cloud's words, they are here.
    Refused(Option<String>),
}

pub enum Found {
    Done(Outcome),
    /// The cloud has a result that the site lacks.
    New(New),
}

/// The cloud's word on a result.
pub struct New {
    body: Vec<u8>,
    named: Read,
    word: Word,
}
/// When it was given, and whose the result is there.
pub struct Word {
    /// The day on which the question or the upload was sent, so that midnight cannot stretch it.
    pub(crate) day: i64,
    /// How often the epoch had changed when the site heard it.
    pub(crate) change: i64,
    pub(crate) writer: String,
    pub(crate) confirmed: String,
}

/// What a fill needs of the shell.
pub trait Fetch {
    /// Gets each of these files with `Lookups::fetch`, many at once. The first that fails ends it.
    async fn all(&self, files: Vec<Digest>) -> Outcome;
    /// The right to have trees in memory, until it is dropped.
    type Room;
    async fn room(&self) -> Self::Room;
}

/// A cloud, and what a site remembers of its answers until it ends.
pub struct Lookups<U> {
    pub cloud: Cloud<U>,
    known: Mutex<Known>,
}

type Key = (String, String); // the project and the hash

#[derive(Default)]
struct Known {
    /// By project: which change of the epoch was heard, and when the request began that heard it.
    heard: HashMap<String, (i64, i64)>,
    /// Since when.
    misses: HashMap<Key, i64>,
    /// Results that are asked about, until a client stores one.
    asking: HashSet<Key>,
    /// By project: since when there is no room.
    closed: HashMap<String, i64>,
}

/// A question under way. An upload in the meantime ends its right to say that the result is missing.
struct Asking<'a> {
    known: &'a Mutex<Known>,
    key: Key,
}
impl<'a> Asking<'a> {
    fn new(known: &'a Mutex<Known>, key: Key) -> Self {
        lock(known).asking.insert(key.clone());
        Asking { known, key }
    }
    fn alone(&self) -> bool {
        lock(self.known).asking.contains(&self.key)
    }
    fn missing(self, now: i64) {
        let mut known = lock(self.known);
        if !known.asking.contains(&self.key) {
            return;
        }
        // To forget all of them costs one question for each that is looked up again.
        if known.misses.len() >= MAX_MISSES {
            known.misses.clear();
        }
        known.misses.insert(self.key.clone(), now);
    }
}
impl Drop for Asking<'_> {
    fn drop(&mut self) {
        lock(self.known).asking.remove(&self.key);
    }
}

/// Whether so little time has passed. Not if the clock has gone back.
fn within(since: Option<&i64>, now: i64, time: i64) -> bool {
    since.is_some_and(|since| (0..time).contains(&(now - since)))
}

impl<U: Upstream> Lookups<U> {
    pub fn new(upstream: U) -> Self {
        Lookups {
            cloud: Cloud::new(upstream),
            known: Mutex::default(),
        }
    }

    /// The cloud has taken this result from a client, so it is no longer missing.
    pub(crate) fn stored(&self, project: &str, hash: &str) {
        let key = (project.into(), hash.into());
        let mut known = lock(&self.known);
        known.misses.remove(&key);
        known.asking.remove(&key);
    }

    /// Looks at the store and at what is remembered. `since` is the day on which the lookup began, if it has looked
    /// before: a confirmation of that day will do though midnight has passed.
    pub async fn look<D: Db, B, O: Outside>(
        &self,
        p: &mut Visit<'_, D, B, O>,
        hash: &str,
        since: Option<i64>,
    ) -> Result<Look> {
        let read = Stmt::new(sql!(
            "SELECT now.*, changes, ${TODAY} AS today, results.hash IS NOT NULL AS held,
            iif(results.change = cloud.changes, asked, 0) AS asked FROM ${STATE} AS now, cloud
            LEFT JOIN results ON hash = ?2 AND writer NOT IN ${REMOVED} AND NOT emptying"
        ))
        .bind(limits(p, 10))
        .bind(hash);
        let rows = run(&p.project.db, read).await?;
        let (state, row) = look(p, rows)?;
        let (day, changes, asked) = (row.int("today"), row.int("changes"), row.int("asked"));
        let since = since.unwrap_or(day);
        let good = (since..=day).contains(&asked);

        let (now, name) = (p.out.now(), &p.project.name);
        let known = lock(&self.known);
        let heard = known.heard.get(name).filter(|(change, _)| *change == changes);
        let heard = within(heard.map(|(_, at)| at), now, HEARD);
        let missing = within(known.misses.get(&(name.clone(), hash.into())), now, PAUSE);
        let no_room = state.full || state.emptying != 0 || within(known.closed.get(name), now, PAUSE);
        drop(known);
        // A project over its limits says so by itself.
        let next = if state.spent != 0 || (good && heard) {
            Next::Answer(Ready::Good(since))
        } else if missing {
            Next::Answer(Ready::Missing)
        } else if no_room && !row.is("held") {
            Next::Answer(Ready::Closed)
        } else if self.cloud.is_away(p.out) {
            Next::Answer(Ready::Unsure)
        } else {
            Next::Ask { heard }
        };
        Ok(Look { next, day, changes })
    }

    /// Answers a lookup from the store.
    pub async fn finish<D: Db, B: Blobs, O: Outside>(
        &self,
        p: &mut Visit<'_, D, B, O>,
        hash: &str,
        ready: Ready,
    ) -> Result<Answer<B::Body>> {
        let since = match ready {
            Ready::Good(day) => Some(day),
            Ready::Unsure => None,
            Ready::Missing => return Ok(not_stored()),
            Ready::Closed => return Ok(closed()),
            Ready::Stranger(words) => return Ok(Answer::new(401, words)),
        };
        let answer = get_result(p, hash).await?;
        if answer.status == 404 && self.is_closed(&p.project.name, p.out) {
            return Ok(closed());
        }
        let Some(Body::Bytes(body)) = &answer.body else {
            return Ok(answer);
        };
        // Since the store was made right, the result may have made place for another, or the epoch may have changed.
        let still = Stmt::new(sql!(
            "SELECT 1 FROM results, cloud WHERE hash = ?1 AND body = ?2 AND results.change = cloud.changes
            AND asked >= ifnull(?3, ${TODAY} - ?4)"
        ))
        .bind(hash)
        .bind(body.as_slice())
        .bind(since)
        .bind(HELD);
        let still = run(&p.project.db, still).await?;
        Ok(if still.rows.is_empty() { not_stored() } else { answer })
    }

    /// Asks the cloud about a result, and makes the store right unless files are to be fetched for that. Calls `heard`
    /// once it knows whether the answer is usable, and not at all if that says nothing about the cloud.
    pub async fn question<D: Db, B: Blobs<Body = U::Body>, O: Outside>(
        &self,
        lookup: &Lookup<D, B, O>,
        heard: impl FnOnce(bool),
    ) -> Found {
        let asked = self.ask(lookup, heard).await;
        asked.unwrap_or_else(|error| Found::Done(lookup.failed(&error.0)))
    }

    async fn ask<D: Db, B: Blobs<Body = U::Body>, O: Outside>(
        &self,
        lookup: &Lookup<D, B, O>,
        heard: impl FnOnce(bool),
    ) -> Result<Found> {
        let Lookup { project, hash, out, .. } = lookup;
        let done = |outcome| Ok(Found::Done(outcome));
        let mut p = lookup.visit();
        // The one before may have settled it, or the cloud may have gone away while this one waited.
        let seen = self.look(&mut p, hash, None).await?;
        match seen.next {
            Next::Ask { .. } => {}
            Next::Answer(Ready::Unsure) => {
                heard(false);
                return done(Outcome::Unsure);
            }
            Next::Answer(_) => return done(Outcome::Settled),
        }
        let asking = Asking::new(&self.known, lookup.key());
        let began = out.now();
        let (meaning, reply) = match self.cloud.ask(&p.who, lookup.ask("ac", hash), out).await {
            Said::Answer(meaning, reply) => (meaning, reply),
            Said::Paused(status, words) => return done(refused(status, words)),
            Said::Away | Said::Bad(_) | Said::Broken(_) => {
                heard(false);
                return done(Outcome::Unsure);
            }
        };
        let Reply {
            status, epoch, body, ..
        } = reply;
        let epoch = epoch.unwrap_or_default();
        if meaning == Meaning::Stranger {
            return done(refused(status, reply.words));
        }
        let change = self.hear(&p, &epoch, seen.changes, began).await?;
        heard(true);
        if !matches!(meaning, Meaning::Good | Meaning::Missing) {
            return done(refused(status, reply.words));
        }
        // The epoch has changed since the question was sent, so this answer says nothing. The lookup asks again.
        let Some(change) = change else {
            return done(Outcome::Settled);
        };
        if meaning == Meaning::Missing {
            if asking.alone() {
                let gone = Stmt::new(sql!("DELETE FROM results WHERE hash = ?1")).bind(hash.as_str());
                count_rows(&p, &batch(&project.db, [gone]).await?).await;
            }
            asking.missing(out.now());
            return done(Outcome::Settled);
        }
        // Whom the site has removed counts as absent, though the cloud does not know it yet.
        if project.removed.contains(&reply.writer) {
            asking.missing(out.now());
            return done(Outcome::Settled);
        }

        let (mut body, flaw) = self.cloud.bounded(body, 0, MAX_RESULT as u64);
        let read = project.bucket.read(&mut body).await;
        drop(body);
        let body = match read {
            Ok(body) => body,
            Err(error) => return done(self.broken(lookup, "the result", &flaw.take().unwrap_or(error.into()))),
        };
        let named = match read_result(&body) {
            Ok(named) => named,
            Err(Malformed(why)) => return done(self.broken(lookup, "the result", &Failure::Cloud(why.into()))),
        };
        let word = Word {
            day: seen.day,
            change,
            writer: reply.writer,
            confirmed: reply.confirmed,
        };
        if word.confirm(&p, hash, &body).await? {
            return done(Outcome::Settled);
        }
        Ok(Found::New(New { body, named, word }))
    }

    /// Takes over the epoch of an answer, unless it has changed since its request began: `changes` is from before that.
    /// Returns how often it has changed by now if the answer counts: it has the epoch that the site knows now. After more
    /// than one change that says nothing, since an old epoch comes back when a member is no longer removed.
    pub(crate) async fn hear<D: Db, B, O>(
        &self,
        p: &Visit<'_, D, B, O>,
        epoch: &str,
        changes: i64,
        began: i64,
    ) -> Result<Option<i64>> {
        let [_, after] = batch(
            &p.project.db,
            [
                Stmt::new(sql!(
                    "UPDATE cloud SET epoch = ?1, changes = changes + 1 WHERE changes = ?2 AND epoch <> ?1"
                ))
                .bind(epoch)
                .bind(changes),
                Stmt::new(sql!(
                    "SELECT epoch = ?1 AND changes <= ?2 + 1 AS counts, changes FROM cloud"
                ))
                .bind(epoch)
                .bind(changes),
            ],
        )
        .await?;
        let Some(row) = after.rows.first().filter(|row| row.is("counts")) else {
            return Ok(None);
        };
        let changes = row.int("changes");
        let mut known = lock(&self.known);
        let heard = known.heard.entry(p.project.name.clone()).or_default();
        // Another answer may have changed it once more by now.
        if changes >= heard.0 {
            *heard = (changes, began);
        }
        Ok(Some(changes))
    }

    /// Stores a result of the cloud, after every file that it names.
    pub async fn fill<D: Db, B: Blobs<Body = U::Body>, O: Outside>(
        &self,
        lookup: &Lookup<D, B, O>,
        new: New,
        files: &impl Fetch,
    ) -> Outcome {
        let asking = Asking::new(&self.known, lookup.key());
        let fault = match self.store(lookup, &new, files).await {
            Ok(outcome) => return outcome,
            Err(fault) => fault,
        };
        match fault {
            Fault::Failed(Error(error)) => {
                self.close(lookup);
                lookup.failed(&error)
            }
            // It would be the same the next time.
            Fault::Malformed(Malformed(why)) => {
                asking.missing(lookup.out.now());
                lookup.failed(&format!("the cloud's result cannot be stored: {why}"))
            }
        }
    }

    async fn store<D: Db, B: Blobs<Body = U::Body>, O: Outside>(
        &self,
        lookup: &Lookup<D, B, O>,
        New { body, named, word }: &New,
        files: &impl Fetch,
    ) -> std::result::Result<Outcome, Fault> {
        let db = &lookup.project.db;
        let mut p = lookup.visit();
        let mut all = Names::default();
        all.extend(named.files.iter().chain(&named.trees));
        for trees in [false, true] {
            if trees {
                let _room = files.room().await;
                if let Some(answer) = open_trees(&mut p, &named.trees, &mut all).await? {
                    return self.not_kept(lookup, &answer);
                }
            }
            self.check(lookup, named, &all)?;
            let lacking = lacking(db, &all.list).await?;
            match files.all(lacking).await {
                Outcome::Settled => {}
                // A login that ends in the middle is no news for the client: the next one goes on from here.
                Outcome::Refused(_) => return Ok(Outcome::Refused(None)),
                Outcome::Unsure => return Ok(Outcome::Unsure),
            }
        }
        p.writer.clone_from(&word.writer);
        let kept = {
            let _room = files.room().await;
            put_result(&mut p, &lookup.hash, body).await?
        };
        if kept.status != 200 {
            return self.not_kept(lookup, &kept);
        }
        // Until here it is due, and if another came first it stays so.
        count_rows(&p, &batch(db, [word.note(&lookup.hash, body)]).await?).await;
        Ok(Outcome::Settled)
    }

    /// Finds what can never be stored before anything of it is fetched.
    fn check<D, B, O>(
        &self,
        lookup: &Lookup<D, B, O>,
        named: &Read,
        all: &Names,
    ) -> std::result::Result<(), Malformed> {
        let larger = |files: &[Digest], most: i64| files.iter().any(|file| file.size > most.max(0) as u64);
        if all.list.len() > MAX_FILES {
            return Err(Malformed("it names too many files"));
        }
        if larger(&named.trees, MAX_TREE) {
            return Err(Malformed("the listing of an output directory is too large"));
        }
        // So is a size below 0.
        if larger(&all.list, lookup.project.max_bytes) {
            return Err(Malformed("a file is larger than max_bytes"));
        }
        Ok(())
    }

    /// The store refused a result or a tree of it.
    fn not_kept<D, B, O: Outside, S>(
        &self,
        lookup: &Lookup<D, B, O>,
        answer: &Answer<S>,
    ) -> std::result::Result<Outcome, Fault> {
        match answer.status {
            507 => {
                self.close(lookup);
                Ok(Outcome::Unsure)
            }
            // A file has gone since it was stored. The next lookup gets it again.
            409 => Ok(lookup.failed(&answer.outcome)),
            _ => Err(Malformed("the store refuses it").into()),
        }
    }

    /// Gets one file from the cloud, unless it is there by now.
    pub async fn fetch<D: Db, B: Blobs<Body = U::Body>, O: Outside>(
        &self,
        lookup: &Lookup<D, B, O>,
        file: &Digest,
    ) -> Outcome {
        self.get(lookup, file).await.unwrap_or_else(|Error(error)| {
            self.close(lookup);
            lookup.failed(&error)
        })
    }

    async fn get<D: Db, B: Blobs<Body = U::Body>, O: Outside>(
        &self,
        lookup: &Lookup<D, B, O>,
        file: &Digest,
    ) -> Result<Outcome> {
        let Digest { hash, size } = file;
        if lacking(&lookup.project.db, std::slice::from_ref(file))
            .await?
            .is_empty()
        {
            return Ok(Outcome::Settled);
        }
        let mut p = lookup.visit();
        let what = format!("the file {hash}");
        let body = match self.cloud.ask(&p.who, lookup.ask("cas", hash), p.out).await {
            Said::Answer(Meaning::Good, reply) => reply.body,
            Said::Answer(Meaning::Missing, _) => {
                return Ok(lookup.failed(&format!("the cloud lacks {what}, which its result names")));
            }
            Said::Answer(_, Reply { status, words, .. }) | Said::Paused(status, words) => {
                return Ok(refused(status, words));
            }
            Said::Bad(why) | Said::Broken(why) => {
                return Ok(lookup.failed(&format!("the cloud did not give {what}: {why}")));
            }
            Said::Away => return Ok(Outcome::Unsure),
        };
        let (mut body, flaw) = self.cloud.bounded(body, *size, *size);
        let put = put_file(&mut p, hash, *size as i64, &mut body).await;
        // Whatever the store made of it, the cloud is to blame.
        if let Some(failure) = flaw.take() {
            return Ok(self.broken(lookup, &what, &failure));
        }
        let answer = put?;
        Ok(match answer.status {
            200 => Outcome::Settled,
            400 => self.broken(lookup, &what, &Failure::Cloud(answer.outcome.into())),
            _ => {
                self.close(lookup);
                Outcome::Unsure
            }
        })
    }

    /// What came was not what the cloud had promised.
    fn broken<D, B, O: Outside>(&self, lookup: &Lookup<D, B, O>, what: &str, failure: &Failure) -> Outcome {
        self.cloud.broken(failure, &lookup.out);
        let why = failure.why();
        lookup.failed(&format!("the cloud did not give {what} as it must be: {why}"))
    }

    /// The store takes nothing now, so for a while nothing is fetched for it.
    pub(crate) fn close<D, B, O: Outside>(&self, lookup: &Lookup<D, B, O>) {
        let (name, now) = (lookup.project.name.clone(), lookup.out.now());
        lock(&self.known).closed.insert(name, now);
    }
    fn is_closed(&self, project: &str, out: &impl Outside) -> bool {
        within(lock(&self.known).closed.get(project), out.now(), PAUSE)
    }
}

impl<D, B, O: Outside> Lookup<D, B, O> {
    /// Logs why the store lacks something that the cloud has.
    pub fn failed(&self, error: &str) -> Outcome {
        let line = json!({ "project": self.project.name, "kind": "fill", "hash": self.hash, "error": error });
        self.out.log(true, &line.to_string());
        Outcome::Unsure
    }
}

impl Word {
    /// Writes it down if the site holds this very body, and says whether it does. Another body must not be served any more.
    pub(crate) async fn confirm<D: Db, B, O: Outside>(
        &self,
        p: &Visit<'_, D, B, O>,
        hash: &str,
        body: &[u8],
    ) -> Result<bool> {
        let other = Stmt::new(sql!("DELETE FROM results WHERE hash = ?1 AND body <> ?2"));
        let confirmed = batch(&p.project.db, [self.note(hash, body), other.bind(hash).bind(body)]).await?;
        count_rows(p, &confirmed).await;
        let [noted, _] = confirmed;
        Ok(noted.changes != 0)
    }

    /// Writes it down for the result with this body. If the epoch has changed since, the result stays due.
    pub(crate) fn note(&self, hash: &str, body: &[u8]) -> Stmt {
        Stmt::new(sql!(
            "UPDATE results SET asked = ?3, change = ?4, writer = ?5, confirmed = ?6 WHERE hash = ?1 AND body = ?2"
        ))
        .bind(hash)
        .bind(body)
        .bind(self.day)
        .bind(self.change)
        .bind(self.writer.as_str())
        .bind(self.confirmed.as_str())
    }
}

/// The client hears of a login that the cloud does not take. Past a limit, it gets what the site holds.
fn refused(status: u16, words: String) -> Outcome {
    Outcome::Refused((status == 401).then_some(words))
}

/// Those of these files that are not stored.
async fn lacking(db: &impl Db, files: &[Digest]) -> Result<Vec<Digest>> {
    let hashes: Vec<&str> = files.iter().map(|file| file.hash.as_str()).collect();
    let find = Stmt::new(sql!(
        "SELECT value FROM json_each(?1) WHERE NOT EXISTS (SELECT 1 FROM files WHERE hash = value)"
    ));
    let rows = run(db, find.bind(Json::from(hashes).to_string())).await?.rows;
    let lacking: HashSet<&str> = rows.iter().filter_map(|row| row.text("value")).collect();
    let lacking = files.iter().filter(|file| lacking.contains(file.hash.as_str()));
    Ok(lacking.cloned().collect())
}
