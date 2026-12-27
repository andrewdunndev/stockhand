//! Lookups and uploads of a site in one exact order: what comes between a question and its answer, and between the answer and the
//! look at the store.
mod stores;

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;

use serde_json::json;
use stockhand_core::app::{Head, Served, Site, open, serve};
use stockhand_core::cache::{Answer, Body, Visit, sha256};
use stockhand_core::lookup::{Behind, Digest, Fetch, Found, Lookup, Lookups, Next, Outcome, Ready};
use stockhand_core::upstream::{Ask, Failure, Flaw, Reply, Upstream};
use stockhand_core::{Blobs, Error, Result, Stored, Value};
use stockhand_test::{action_result, sized_result};
use stores::*;

type Done = Box<dyn FnOnce()>;

/// Answers each question with what stands for it, and before that does what a test wants.
#[derive(Default)]
struct Cloud {
    epoch: RefCell<String>,
    result: RefCell<Vec<u8>>,
    file: RefCell<Vec<u8>>,
    /// What it says to an upload.
    says: Cell<(u16, &'static str)>,
    meanwhile: RefCell<Option<Done>>,
    asked: Cell<usize>,
}
#[derive(Clone)]
struct Line(Rc<Cloud>);
impl Upstream for Line {
    type Body = Vec<u8>;
    async fn send(&self, ask: Ask<'_, Vec<u8>>) -> std::result::Result<Reply<Vec<u8>>, Failure> {
        self.0.asked.update(|n| n + 1);
        let body = if ask.kind == "ac" { &self.0.result } else { &self.0.file };
        // As the cloud says it now, though the answer comes later.
        let (body, epoch) = (body.borrow().clone(), self.0.epoch.borrow().clone());
        does(&self.0.meanwhile);
        let (status, words) = match (&ask.upload, body.is_empty()) {
            (Some(_), _) => self.0.says.get(),
            (None, true) => (404, ""),
            (None, false) => (200, ""),
        };
        Ok(Reply {
            status,
            epoch: Some(epoch),
            realm: None,
            outcome: "stored".into(),
            writer: String::new(),
            confirmed: String::new(),
            body,
            words: words.into(),
        })
    }
    fn whole(&self, bytes: Vec<u8>) -> Vec<u8> {
        bytes
    }
    fn bounded(&self, body: Vec<u8>, least: u64, most: u64) -> (Vec<u8>, Flaw) {
        let flaw = Flaw::default();
        if !(least..=most).contains(&(body.len() as u64)) {
            flaw.note(Failure::Cloud("another size".into()));
        }
        (body, flaw)
    }
}

/// Files that take no large one: the disk is full, or it fails.
#[derive(Clone)]
struct Disk {
    stores: Stores,
    trouble: Rc<Cell<Option<bool>>>,
}
impl Blobs for Disk {
    type Body = Vec<u8>;
    async fn put(&self, key: &str, body: &mut Vec<u8>, sha256: [u8; 32]) -> Result<Stored> {
        match self.trouble.get() {
            None => self.stores.put(key, body, sha256).await,
            Some(true) => Ok(Stored::NoSpace),
            Some(false) => Err(Error("the disk fails".into())),
        }
    }
    async fn get(&self, key: &str) -> Result<Option<(i64, Vec<u8>)>> {
        Blobs::get(&self.stores, key).await
    }
    async fn read(&self, body: &mut Vec<u8>) -> Result<Vec<u8>> {
        self.stores.read(body).await
    }
    async fn delete(&self, keys: &[String]) -> Result<()> {
        self.stores.delete(keys).await
    }
    async fn list(&self, after: Option<&str>) -> Result<stockhand_core::Page> {
        self.stores.list(after).await
    }
}

/// A site whose shell does one thing after the other, as `Front` does it for each result.
#[derive(Clone)]
struct Bench {
    stores: Stores,
    disk: Disk,
    cloud: Rc<Cloud>,
    lookups: Rc<Lookups<Line>>,
    /// Done once: when all files of a fill are there, and between the cloud's answer and the look at the store.
    filled: Rc<RefCell<Option<Done>>>,
    between: Rc<RefCell<Option<Done>>>,
}

fn does(hook: &RefCell<Option<Done>>) {
    let once = hook.take();
    if let Some(once) = once {
        once();
    }
}

/// The cloud has one result with this file.
fn bench(file: &[u8]) -> Bench {
    let stores = stores();
    let cloud = Rc::new(Cloud::default());
    cloud.epoch.replace("e1".into());
    cloud
        .result
        .replace(sized_result(&[(sha256(file), file.len())], &[], ""));
    cloud.file.replace(file.into());
    cloud.says.set((200, ""));
    Bench {
        disk: Disk {
            stores: stores.clone(),
            trouble: Rc::default(),
        },
        lookups: Rc::new(Lookups::new(Line(Rc::clone(&cloud)))),
        filled: Rc::default(),
        between: Rc::default(),
        stores,
        cloud,
    }
}

struct Files<'a>(&'a Bench, &'a Lookup<Stores, Disk, Quiet>);
impl Fetch for Files<'_> {
    async fn all(&self, files: Vec<Digest>) -> Outcome {
        for file in &files {
            let got = self.0.lookups.fetch(self.1, file).await;
            if !matches!(got, Outcome::Settled) {
                return got;
            }
        }
        // The last call, after the trees were opened.
        if files.is_empty() {
            does(&self.0.filled);
        }
        Outcome::Settled
    }
    type Room = ();
    async fn room(&self) {}
}

impl Behind<Stores, Disk, Quiet> for Bench {
    async fn lookup(
        &self,
        visit: &mut Visit<'_, Stores, Disk, Quiet>,
        hash: &str,
        login: &str,
    ) -> Result<Answer<Vec<u8>>> {
        let mut look = self.lookups.look(visit, hash, None).await?;
        if matches!(look.next, Next::Ask { .. }) {
            let lookup = Lookup::new(visit, hash, login);
            if let Found::New(new) = self.lookups.question(&lookup, |_| {}).await {
                self.lookups.fill(&lookup, new, &Files(self, &lookup)).await;
            }
            look = self.lookups.look(visit, hash, Some(look.day)).await?;
        }
        does(&self.between);
        let ready = match look.next {
            Next::Answer(ready) => ready,
            Next::Ask { .. } => Ready::Unsure,
        };
        self.lookups.finish(visit, hash, ready).await
    }
    async fn put_result(
        &self,
        visit: &mut Visit<'_, Stores, Disk, Quiet>,
        hash: &str,
        body: Vec<u8>,
        login: &str,
    ) -> Result<Answer<Vec<u8>>> {
        let lookup = Lookup::new(visit, hash, login);
        let before = self.lookups.before(&lookup).await;
        let (answer, reply) = self.lookups.pass_result(&lookup, &body).await?;
        if let (Some(before), Some(reply)) = (before, reply)
            && let Some(word) = self.lookups.word(&lookup, before, reply).await
        {
            self.lookups.keep_result(&lookup, &body, &word).await;
        }
        Ok(answer)
    }
}

impl Bench {
    fn look(&self, hash: &str) -> Served<Vec<u8>> {
        self.serve("GET", hash, None)
    }
    /// Uploads a result without files.
    fn put(&self, hash: &str) -> Served<Vec<u8>> {
        self.serve("PUT", hash, Some(action_result(&[], &[], "")))
    }
    fn serve(&self, method: &str, hash: &str, body: Option<Vec<u8>>) -> Served<Vec<u8>> {
        let project = open("one", &json!({}), &DEFAULTS, self.stores.clone(), self.disk.clone());
        let site = Site {
            host: None,
            projects: BTreeMap::from([("one".into(), project)]),
        };
        let path = format!("/one/ac/{hash}");
        let length = body.as_ref().map(|body| body.len().to_string());
        let head = Head {
            method,
            path: &path,
            login: None,
            length: length.as_deref(),
        };
        now(serve(&site, self, head, &mut body.unwrap_or_default(), &As(""), &Quiet))
    }
    fn get(&self, hash: &str) -> u16 {
        self.look(hash).status
    }
    fn asked(&self) -> usize {
        self.cloud.asked.take()
    }
    /// A result that the cloud has not confirmed.
    fn unasked(&self) -> impl Fn() + 'static {
        let stores = self.stores.clone();
        move || {
            let values = [ACTION.into(), Value::Blob(action_result(&[], &[], "another"))];
            stores.sql("DELETE FROM results", &[]);
            stores.sql(
                "INSERT INTO results (hash, body, files, db, used) VALUES (?1, ?2, '[]', 500, unixepoch() / 86400)",
                &values,
            );
        }
    }
    fn epoch(&self) -> Vec<Vec<Value>> {
        self.stores.sql("SELECT epoch, changes FROM cloud", &[])
    }
}

const OTHER: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

mod an_answer_from_before_the_last_change_of_the_epoch {
    use super::*;

    /// While the first question is under way, another one hears of a new epoch.
    fn overtaken(bench: &Bench) -> u16 {
        let other = bench.clone();
        bench.cloud.meanwhile.replace(Some(Box::new(move || {
            other.cloud.epoch.replace("e2".into());
            assert_eq!(other.get(OTHER), 200);
        })));
        bench.get(ACTION)
    }

    #[test]
    fn does_not_bring_the_old_one_back_and_stores_nothing() {
        let bench = bench(b"a");
        assert_eq!(overtaken(&bench), 404);
        assert_eq!(bench.epoch(), [["e2".into(), Value::Int(1)]]);
        assert_eq!(bench.stores.sql("SELECT hash FROM results", &[]), [[OTHER.into()]]);
        assert_eq!([bench.get(ACTION), bench.get(OTHER)], [200, 200]);
    }

    #[test]
    fn confirms_nothing() {
        let bench = bench(b"a");
        assert_eq!(bench.get(ACTION), 200);
        bench.stores.sql("UPDATE results SET asked = asked - 1", &[]);
        assert_eq!(overtaken(&bench), 404);
        let good = "SELECT hash FROM results WHERE change = 2";
        assert_eq!(bench.stores.sql(good, &[]), [[OTHER.into()]]);
    }

    #[test]
    fn deletes_nothing() {
        let bench = bench(b"a");
        assert_eq!(bench.get(ACTION), 200);
        bench.stores.sql("UPDATE results SET asked = asked - 1", &[]);
        let result = bench.cloud.result.take();
        let (other, whole) = (bench.clone(), result.clone());
        bench.cloud.meanwhile.replace(Some(Box::new(move || {
            other.cloud.epoch.replace("e2".into());
            other.cloud.result.replace(whole.clone());
            assert_eq!(other.get(OTHER), 200);
        })));
        assert_eq!(bench.get(ACTION), 404);
        bench.asked();
        assert_eq!(bench.get(ACTION), 200);
        assert_eq!(
            bench.asked(),
            1,
            "its file is still there, and the miss is not remembered"
        );
    }
}

#[test]
fn an_epoch_that_comes_back_makes_no_older_answer_count() {
    let bench = bench(b"a");
    assert_eq!(bench.get(ACTION), 200);
    bench.stores.sql("UPDATE results SET asked = asked - 1", &[]);
    // A miss: a result would not be served for its old change either.
    let result = bench.cloud.result.take();
    let other = bench.clone();
    bench.cloud.meanwhile.replace(Some(Box::new(move || {
        other.stores.sql("UPDATE cloud SET changes = changes + 2", &[]);
        other.cloud.result.replace(result.clone());
    })));
    bench.get(ACTION);
    assert_eq!(bench.stores.sql("SELECT hash FROM results", &[]), [[ACTION.into()]]);
    assert_eq!(bench.get(ACTION), 200, "the miss is not remembered");
}

#[test]
fn an_epoch_that_comes_back_brings_no_older_result_back() {
    let bench = bench(b"a");
    assert_eq!(bench.get(ACTION), 200);
    // A member is removed, and the cloud deletes what it wrote. Then it is let back in.
    bench.cloud.result.take();
    for epoch in ["e2", "e1"] {
        bench.cloud.epoch.replace(epoch.into());
        assert_eq!(bench.put(OTHER).status, 200);
    }
    assert_eq!(bench.epoch(), [["e1".into(), Value::Int(3)]]);
    bench.asked();
    assert_eq!([bench.get(OTHER), bench.asked() as u16], [200, 0]);
    assert_eq!([bench.get(ACTION), bench.asked() as u16], [404, 1], "it is asked about");
}

#[test]
fn an_epoch_that_comes_back_during_a_fill_makes_its_result_due() {
    let bench = bench(b"a");
    let stores = bench.stores.clone();
    bench.filled.replace(Some(Box::new(move || {
        stores.sql("UPDATE cloud SET changes = changes + 2", &[]);
    })));
    assert_eq!([bench.get(ACTION), bench.get(ACTION)], [404, 200]);
    assert_eq!(bench.asked(), 3, "its file is there");
}

mod between_the_cloud_and_the_answer {
    use super::*;

    #[test]
    fn an_evicted_result_is_a_miss() {
        let bench = bench(b"a");
        let stores = bench.stores.clone();
        bench.between.replace(Some(Box::new(move || {
            stores.sql("DELETE FROM results", &[]);
        })));
        assert_eq!([bench.get(ACTION), bench.get(ACTION)], [404, 200]);
    }

    #[test]
    fn a_result_that_nobody_confirmed_takes_the_place_and_is_not_served() {
        let bench = bench(b"a");
        bench.between.replace(Some(Box::new(bench.unasked())));
        assert_eq!([bench.get(ACTION), bench.get(ACTION)], [404, 200]);
    }

    #[test]
    fn a_new_epoch_takes_the_result_away() {
        let bench = bench(b"a");
        let stores = bench.stores.clone();
        bench.between.replace(Some(Box::new(move || {
            stores.sql("UPDATE cloud SET epoch = 'e2', changes = changes + 1", &[]);
        })));
        assert_eq!(bench.get(ACTION), 404);
    }
}

mod a_fill {
    use super::*;

    #[test]
    fn stores_no_result_when_a_file_has_gone_again() {
        let bench = bench(b"a");
        let stores = bench.stores.clone();
        bench.filled.replace(Some(Box::new(move || {
            stores.sql("DELETE FROM files", &[]);
        })));
        assert_eq!(bench.get(ACTION), 404);
        assert_eq!(
            bench.stores.sql("SELECT hash FROM results", &[]),
            Vec::<Vec<Value>>::new()
        );
        assert_eq!(bench.get(ACTION), 200);
    }

    #[test]
    fn does_not_confirm_a_result_that_came_first() {
        let bench = bench(b"a");
        bench.filled.replace(Some(Box::new(bench.unasked())));
        assert_eq!(bench.get(ACTION), 404);
        let served = bench.look(ACTION);
        let Some(Body::Bytes(body)) = served.body else {
            panic!("no body")
        };
        assert_eq!(body, *bench.cloud.result.borrow());
    }

    #[test]
    fn pauses_and_wakes_the_timer_when_the_disk_is_full_or_fails() {
        for full in [true, false] {
            let bench = bench(&[b'.'; 20_000]);
            bench.disk.trouble.set(Some(full));
            let served = bench.look(ACTION);
            assert_eq!((served.status, served.wants_room), (404, true));
            assert_eq!(bench.asked(), 2);
            let served = bench.look(OTHER);
            assert_eq!((served.status, served.wants_room), (404, true));
            assert_eq!(bench.asked(), 0);
        }
    }
}

mod an_upload {
    use super::*;

    #[test]
    fn hears_the_epoch_and_makes_older_results_due() {
        let bench = bench(b"a");
        assert_eq!(bench.get(ACTION), 200);
        bench.cloud.epoch.replace("e2".into());
        assert_eq!(bench.put(OTHER).status, 200);
        bench.asked();
        assert_eq!([bench.get(OTHER), bench.asked() as u16], [200, 0], "it is good");
        assert_eq!([bench.get(ACTION), bench.asked() as u16], [200, 1], "it is asked about");
    }

    #[test]
    fn is_not_kept_when_the_epoch_has_changed_since_it_was_sent() {
        for changes in [1, 2] {
            let bench = bench(b"a");
            assert_eq!(bench.get(ACTION), 200);
            let stores = bench.stores.clone();
            bench.cloud.meanwhile.replace(Some(Box::new(move || {
                // Once to another, or away and back.
                let epoch = if changes == 1 { "e2" } else { "e1" };
                let change = "UPDATE cloud SET epoch = ?1, changes = changes + ?2";
                stores.sql(change, &[epoch.into(), Value::Int(changes)]);
            })));
            assert_eq!(bench.put(OTHER).status, 200);
            assert_eq!(bench.stores.sql("SELECT hash FROM results", &[]), [[ACTION.into()]]);
            let epoch: Value = if changes == 1 { "e2" } else { "e1" }.into();
            assert_eq!(bench.epoch(), [[epoch, Value::Int(changes + 1)]]);
        }
    }

    #[test]
    fn counts_for_the_day_on_which_it_was_sent() {
        let bench = bench(b"a");
        assert_eq!(bench.put(OTHER).status, 200);
        let good = "SELECT asked = unixepoch() / 86400 AS good FROM results";
        assert_eq!(bench.stores.sql(good, &[]), [[Value::Int(1)]]);
    }

    #[test]
    fn that_does_not_fit_in_the_cloud_does_not_wake_the_timer_here() {
        let bench = bench(b"a");
        let full = "the cache is full, it takes files again when an hourly run finds enough unused for 2 days";
        bench.cloud.says.set((507, full));
        let served = bench.put(OTHER);
        let Some(Body::Bytes(words)) = served.body else {
            panic!("no body")
        };
        assert_eq!(String::from_utf8(words).unwrap(), format!("{full}\n"));
        assert_eq!((served.status, served.wants_room), (507, false));
    }
}

mod the_bytes_of_an_answer {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use std::time::Duration;
    use stockhand_local::cloud::{ENOUGH, Http};
    use stockhand_local::files::Body;
    use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf};
    use tokio::time::{Instant, Sleep, sleep};

    /// Gives a byte every 9 seconds, and never ends.
    struct Trickle(Pin<Box<Sleep>>);
    impl AsyncRead for Trickle {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buffer: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            std::task::ready!(self.0.as_mut().poll(cx));
            self.0 = Box::pin(sleep(Duration::from_secs(9)));
            buffer.put_slice(b".");
            Poll::Ready(Ok(()))
        }
    }

    /// Time leaps on whenever all wait.
    fn run(test: impl Future<Output = ()>) {
        let mut runtime = tokio::runtime::Builder::new_current_thread();
        runtime.enable_all().start_paused(true).build().unwrap().block_on(test);
    }
    fn bounded(body: Body, size: u64) -> (Body, Flaw) {
        Http::new("http://127.0.0.1", None).unwrap().bounded(body, size, size)
    }

    #[test]
    fn must_not_trickle_for_ever() {
        run(async {
            let start = Instant::now();
            let trickle = Trickle(Box::pin(sleep(Duration::ZERO)));
            let (mut body, flaw) = bounded(Box::new(trickle), 1_000_000);
            assert!(body.read_to_end(&mut vec![]).await.is_err());
            assert_eq!(flaw.take().unwrap().why(), "the bytes came too slowly");
            assert_eq!(start.elapsed().as_secs(), 60 + 1_000_000 / 32_768);
        });
    }

    #[test]
    fn that_come_too_slowly_are_the_clouds_fault_only_if_little_else_has_moved() {
        for (others, blamed) in [(ENOUGH - 1000, true), (ENOUGH, false)] {
            run(async {
                let http = Http::new("http://127.0.0.1", None).unwrap();
                let trickle = Trickle(Box::pin(sleep(Duration::ZERO)));
                let (mut body, flaw) = http.bounded(Box::new(trickle), 1000, 1000);
                http.moved().fetch_add(others, std::sync::atomic::Ordering::Relaxed);
                assert!(body.read_to_end(&mut vec![]).await.is_err());
                assert_eq!(matches!(flaw.take(), Some(Failure::Cloud(_))), blamed);
            });
        }
    }

    #[test]
    fn may_wait_for_a_slow_disk() {
        run(async {
            let (mut body, flaw) = bounded(Box::new(std::io::Cursor::new(vec![1; 100])), 100);
            for _ in 0..100 {
                sleep(Duration::from_secs(60)).await;
                assert_eq!(body.read_u8().await.unwrap(), 1);
            }
            assert_eq!(body.read(&mut [0]).await.unwrap(), 0);
            assert!(flaw.take().is_none());
        });
    }
}
