//! A site in front of a cloud: how its lookups wait for each other, and for how long, and how its uploads pass.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use stockhand_core::cache::{Answer, Counts, Visit, count, epoch};
use stockhand_core::identity::token_only;
use stockhand_core::lookup::{Behind, Digest, Fetch, Found, Lookup, Lookups, Next, Outcome, Ready};
use stockhand_core::upstream::Cloud;
use stockhand_core::{Outside, Result, lock};
use tokio::sync::watch::{Receiver, channel};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;
use tokio::time::{Instant, timeout, timeout_at};

use crate::cloud::{ENOUGH, Http};
use crate::database::Shared;
use crate::files::{Body, Files};
use crate::upload::{PATIENCE, Upload};

/// How long a lookup waits for the cloud. Bazel gives up after the 10 s of `--remote_timeout`.
const LOOKUP: Duration = Duration::from_secs(8);
/// And then for its own store. An upload waits as long for what it reads there before the cloud is asked, and for the epoch.
const LAST: Duration = Duration::from_secs(1);
/// So many questions at once, and so many files.
const QUESTIONS: usize = 64;
const FILES: usize = 32;
/// So many results at once wait for their files. Bazel opens up to 100 connections (`--remote_max_connections`), each with
/// one lookup, so an empty site finds a place for all of a build's. One that finds none is not kept, and its lookup is a
/// miss. Each holds its body and the names of its files in memory: a few KB, and about 8 MB for the largest, with 10,000
/// files. So all together hold about 1 GB at most.
const FILLS: usize = 128;
/// So many uploads at once. Each Bazel opens up to 100 connections, so two main jobs find a place for all of theirs.
/// Half of the server's connections stay free for lookups. Each holds under 1 MB in memory: some buffers of `BUFFER` here
/// and in hyper, and `AHEAD` of them for its copy.
const UPLOADS: usize = 256;
/// How long an upload waits for its place. That is lost time: Bazel gives up on one that stands still for its
/// `--remote_timeout`, 60 s for a main job with the README's lines.
const PLACE: Duration = Duration::from_secs(30);
/// So many fills and uploads at once have trees in memory, each at most 16 MiB at a time.
const TREES: usize = 4;
/// A lookup asks again if the epoch has changed under its question, or if it had joined one that was refused.
const TRIES: usize = 3;

pub struct Front(Arc<Inner>);

struct Inner {
    lookups: Lookups<Http>,
    /// The bytes that the cloud has given and taken.
    moved: Arc<AtomicU64>,
    /// By project and hash.
    questions: Joins,
    files: Joins,
    /// By project, the last question that was to hear the epoch. It tells `true` if there was no usable answer, and
    /// ends when it has heard.
    hearings: Mutex<HashMap<String, Receiver<bool>>>,
    asking: Arc<Semaphore>,
    filling: Arc<Semaphore>,
    uploading: Arc<Semaphore>,
    fetching: Arc<Semaphore>,
    opening: Arc<Semaphore>,
}

/// What a lookup waits for.
enum Wait {
    Epoch(Receiver<bool>),
    Question(Joined),
}

impl Front {
    pub fn new(cloud: Http) -> Self {
        let places = |count| Arc::new(Semaphore::new(count));
        Front(Arc::new(Inner {
            moved: cloud.moved(),
            lookups: Lookups::new(cloud),
            questions: Joins::default(),
            files: Joins::default(),
            hearings: Mutex::default(),
            asking: places(QUESTIONS),
            filling: places(FILLS),
            uploading: places(UPLOADS),
            fetching: places(FILES),
            opening: places(TREES),
        }))
    }

    pub fn cloud(&self) -> &Cloud<Http> {
        &self.0.lookups.cloud
    }

    /// Makes the store right about a result. Says in `asked` whether it had to wait for the cloud, and whether that
    /// has answered.
    async fn ready<O: Outside + Clone + Send + Sync + 'static>(
        &self,
        visit: &mut Visit<'_, Shared, Files, O>,
        hash: &str,
        login: &str,
        asked: &mut Option<bool>,
    ) -> Result<Ready> {
        let (mut since, mut own) = (None, 0);
        loop {
            let look = self.0.lookups.look(visit, hash, since).await?;
            since.get_or_insert(look.day);
            let heard = match look.next {
                Next::Answer(ready) => return Ok(ready),
                Next::Ask { .. } if own == TRIES => return Ok(Ready::Unsure),
                Next::Ask { heard } => heard,
            };
            asked.get_or_insert(false);
            let lookup = Lookup::new(visit, hash, login);
            let joined = match self.0.wait(lookup, &visit.project.name, hash, heard) {
                Wait::Epoch(mut heard) => {
                    // An error is its end.
                    let _ = heard.changed().await;
                    if *heard.borrow() {
                        return Ok(Ready::Unsure);
                    }
                    continue;
                }
                Wait::Question(joined) => joined,
            };
            let mine = joined.mine;
            own += usize::from(mine);
            match joined.end().await {
                Outcome::Settled => *asked = Some(true),
                Outcome::Unsure => return Ok(Ready::Unsure),
                Outcome::Refused(words) if mine => return Ok(words.map_or(Ready::Unsure, Ready::Stranger)),
                // It was another's login that was refused.
                Outcome::Refused(_) => {}
            }
        }
    }
}

impl<O: Outside + Clone + Send + Sync + 'static> Behind<Shared, Files, O> for Front {
    fn login(&self, login: &str) -> Option<String> {
        token_only(login)
    }

    async fn lookup(&self, visit: &mut Visit<'_, Shared, Files, O>, hash: &str, login: &str) -> Result<Answer<Body>> {
        let end = Instant::now() + LOOKUP;
        let (mut asked, before) = (None, self.0.moved.load(Relaxed));
        let ready = timeout_at(end, self.ready(visit, hash, login, &mut asked)).await;
        let cloud = &self.0.lookups.cloud;
        let ready = match ready {
            Ok(ready) => {
                if asked == Some(true) {
                    cloud.looked_up(true, visit.out);
                }
                ready?
            }
            Err(_) => {
                let moved = self.0.moved.load(Relaxed) - before;
                if asked.is_some() && moved < ENOUGH {
                    cloud.looked_up(false, visit.out);
                }
                Ready::Unsure
            }
        };
        let answer = timeout_at(end + LAST, self.0.lookups.finish(visit, hash, ready)).await;
        answer.unwrap_or_else(|_| {
            visit.late = true;
            Ok(Answer::new(404, "the cache was too slow to look"))
        })
    }

    async fn put_file(
        &self,
        visit: &mut Visit<'_, Shared, Files, O>,
        hash: &str,
        size: i64,
        body: &mut Body,
        login: &str,
    ) -> Result<Answer<Body>> {
        let Ok(_place) = timeout(PLACE, self.0.uploading.acquire()).await else {
            return Ok(busy());
        };
        let inner = Arc::clone(&self.0);
        let lookup = Arc::new(Lookup::new(visit, hash, login));
        let (upload, passed, mut copied) = Upload::new(size as u64, body);
        // In a task of its own, or giving up on it could leave an object without a row.
        let copying = {
            let (inner, lookup) = (Arc::clone(&inner), Arc::clone(&lookup));
            tokio::spawn(async move {
                if copied.begins().await {
                    let flaw = copied.flaw();
                    inner.lookups.keep_file(&lookup, size, Box::new(copied), &flaw).await;
                }
            })
        };
        let answer = inner.lookups.pass_file(&lookup, size as u64, passed).await;
        upload.answered();
        if answer.as_ref().is_ok_and(|answer| answer.status == 200) {
            if upload.keep().await {
                lookup.failed("the disk was too slow to keep an upload");
            }
            // A result that names it comes next. If the disk takes longer, the copy still goes on.
            let _ = timeout(PATIENCE, copying).await;
        }
        *body = upload.rest();
        answer
    }

    async fn put_result(
        &self,
        visit: &mut Visit<'_, Shared, Files, O>,
        hash: &str,
        body: Vec<u8>,
        login: &str,
    ) -> Result<Answer<Body>> {
        let Ok(_place) = timeout(PLACE, self.0.uploading.acquire()).await else {
            return Ok(busy());
        };
        let lookup = Lookup::new(visit, hash, login);
        let lookups = &self.0.lookups;
        let slow = |_| {
            lookup.failed("the database was too slow to keep an upload");
        };
        let before = timeout(LAST, lookups.before(&lookup)).await;
        let before = before.map_err(slow).ok().flatten();
        let (answer, reply) = lookups.pass_result(&lookup, &body).await?;
        let keep = async {
            if let (Some(before), Some(reply)) = (before, reply)
                && let Some(word) = lookups.word(&lookup, before, reply).await
            {
                let _room = self.0.opening.acquire().await;
                lookups.keep_result(&lookup, &body, &word).await;
            }
        };
        // If it is given up, the next lookup does the rest.
        let _ = timeout(PATIENCE, keep).await.map_err(slow);
        Ok(answer)
    }

    /// Nobody waits for that, since the store may be slow.
    async fn count(&self, visit: &Visit<'_, Shared, Files, O>, add: Counts) {
        let visit = Lookup::new(visit, "", "");
        tokio::spawn(async move { count(&visit.visit(), add).await });
    }

    /// The answer stands, so it goes without a header that takes too long.
    async fn epoch(&self, visit: &Visit<'_, Shared, Files, O>) -> Result<Option<String>> {
        let most = if visit.late { Duration::ZERO } else { LAST };
        Ok(timeout(most, epoch(visit)).await.ok().and_then(Result::ok))
    }
}

fn busy() -> Answer<Body> {
    Answer::new(507, "too many uploads wait for the cloud")
}

impl Inner {
    /// Joins what is under way, or begins it. Nothing here waits, so no two begin the same.
    fn wait<O: Outside + Send + Sync + 'static>(
        self: &Arc<Self>,
        lookup: Lookup<Shared, Files, O>,
        project: &str,
        hash: &str,
        heard: bool,
    ) -> Wait {
        let mut hearing = None;
        if !heard {
            let mut hearings = lock(&self.hearings);
            if let Some(last) = hearings.get(project)
                && last.has_changed().is_ok_and(|changed| !changed)
            {
                return Wait::Epoch(last.clone());
            }
            let (tell, hear) = channel(false);
            hearings.insert(project.into(), hear);
            hearing = Some(tell);
        }
        let inner = Arc::clone(self);
        let question = async move {
            let place = inner.asking.acquire().await;
            let tell = |usable| {
                if let Some(tell) = hearing
                    && !usable
                {
                    tell.send_replace(true);
                }
            };
            let found = inner.lookups.question(&lookup, tell).await;
            // A long fill must not keep others from asking.
            drop(place);
            match found {
                Found::Done(outcome) => outcome,
                Found::New(new) => {
                    let Ok(_place) = inner.filling.try_acquire() else {
                        return lookup.failed("too many other results wait for their files");
                    };
                    let lookup = Arc::new(lookup);
                    let files = Fetching {
                        inner: Arc::clone(&inner),
                        lookup: Arc::clone(&lookup),
                        project: lookup.visit().project.name.clone(),
                    };
                    inner.lookups.fill(&lookup, new, &files).await
                }
            }
        };
        Wait::Question(self.questions.join(format!("{project}/{hash}"), question))
    }
}

/// Fetches the files of one result, with the login of its lookup.
struct Fetching<O> {
    inner: Arc<Inner>,
    lookup: Arc<Lookup<Shared, Files, O>>,
    project: String,
}

impl<O: Outside + Send + Sync + 'static> Fetch for Fetching<O> {
    async fn all(&self, files: Vec<Digest>) -> Outcome {
        let mut files = files.into_iter();
        // Those that wait for a file end with this set, but the file goes on.
        let mut waiting = JoinSet::new();
        loop {
            while waiting.len() < FILES
                && let Some(file) = files.next()
            {
                let (inner, lookup) = (Arc::clone(&self.inner), Arc::clone(&self.lookup));
                waiting.spawn(inner.file(lookup, format!("{}/{}", self.project, file.hash), file));
            }
            match waiting.join_next().await {
                None => return Outcome::Settled,
                Some(Ok(Outcome::Settled)) => {}
                Some(Ok(outcome)) => return outcome,
                Some(Err(_)) => return Outcome::Unsure,
            }
        }
    }

    type Room = Option<OwnedSemaphorePermit>;
    async fn room(&self) -> Self::Room {
        Arc::clone(&self.inner.opening).acquire_owned().await.ok()
    }
}

impl Inner {
    /// Gets a file, or waits for whoever gets it already.
    async fn file<O: Outside + Send + Sync + 'static>(
        self: Arc<Self>,
        lookup: Arc<Lookup<Shared, Files, O>>,
        key: String,
        file: Digest,
    ) -> Outcome {
        loop {
            let (inner, lookup, file) = (Arc::clone(&self), Arc::clone(&lookup), file.clone());
            let joined = self.files.join(key.clone(), async move {
                let _place = inner.fetching.acquire().await;
                inner.lookups.fetch(&lookup, &file).await
            });
            let mine = joined.mine;
            match joined.end().await {
                // It was another's login that was refused.
                Outcome::Refused(_) if !mine => {}
                outcome => return outcome,
            }
        }
    }
}

/// Work that is done once for all who want it at the same time, by its name.
#[derive(Default)]
struct Joins(Arc<Mutex<HashMap<String, Receiver<Option<Outcome>>>>>);

struct Joined {
    /// Whether the work began for this one.
    mine: bool,
    end: Receiver<Option<Outcome>>,
}

impl Joins {
    /// The work runs in a task that belongs to nobody, so it goes on when all who wait have left.
    fn join(&self, name: String, work: impl Future<Output = Outcome> + Send + 'static) -> Joined {
        let mut all = lock(&self.0);
        if let Some(end) = all.get(&name) {
            let end = end.clone();
            return Joined { mine: false, end };
        }
        let (tell, end) = channel(None);
        all.insert(name.clone(), end.clone());
        let entry = Entry(Arc::clone(&self.0), name);
        tokio::spawn(async move {
            let outcome = {
                let _entry = entry;
                work.await
            };
            // Whoever comes now begins anew, and sees what the store says.
            tell.send_replace(Some(outcome));
        });
        Joined { mine: true, end }
    }
}

/// Removes the name also after a panic, and when the task is dropped.
struct Entry(Arc<Mutex<HashMap<String, Receiver<Option<Outcome>>>>>, String);
impl Drop for Entry {
    fn drop(&mut self) {
        lock(&self.0).remove(&self.1);
    }
}

impl Joined {
    async fn end(mut self) -> Outcome {
        let end = self.end.wait_for(Option::is_some).await;
        // Without an end the work has failed.
        end.ok().and_then(|end| end.clone()).unwrap_or(Outcome::Unsure)
    }
}
