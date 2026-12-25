//! A simulated few months of two projects under each seed: the core as it is, the real SQL in the shipped `Database`,
//! large files in memory, and a scheduler that may switch tasks before every call to either. Tasks stall for days,
//! die, and see calls fail. As `test/race.ts`, with small limits: see `small` in Cargo.toml.
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::future::poll_fn;
use std::path::Path;
use std::pin::Pin;
use std::process::ExitCode;
use std::rc::Rc;
use std::sync::{Arc, LazyLock, Mutex};
use std::task::{Context, Poll, Waker};

use serde_json::json;
use sha2::{Digest, Sha256};
use stockhand_core::app::{Defaults, Head, Site, open, serve, tick};
use stockhand_core::cache::{Body, sha256};
use stockhand_core::config::Config;
use stockhand_core::identity::{Access, Identify, Identity};
use stockhand_core::{Blobs, Db, Done, Error, Object, Outside, Page, Result, Stmt, Stored, Value};
use stockhand_local::database::Database;
use stockhand_test::{action_result, tree};

const HOUR: i64 = 3600;
const DAY: i64 = 24 * HOUR;
/// 2027-01-20.
const START: i64 = 1_800_403_200;
/// Someone else's object, in every bucket from the start.
const FOREIGN: &str = "backups/2026.tar";
/// The farm. Bob has less of a day than the project.
const MEMBERS: [&str; 2] = ["ann", "bob"];
const BOBS_DAY: i64 = 4000;
/// Every project here names all of its limits.
const DEFAULTS: Defaults = Defaults {
    max_bytes: 0,
    max_puts: 0,
    max_requests: 0,
    max_rows: 0,
};

/// What the clients of a project send, the same under every seed.
struct Goods {
    name: &'static str,
    files: BTreeMap<String, Vec<u8>>,
    /// The files that are no trees.
    hashes: Vec<String>,
    trees: BTreeMap<String, Vec<String>>,
    actions: Vec<String>,
}
static GOODS: LazyLock<[Goods; 2]> = LazyLock::new(|| ["one", "two"].map(goods));

fn goods(name: &'static str) -> Goods {
    let mut files = BTreeMap::new();
    let mut hashes = vec![];
    for i in 0..28 {
        // Two in three are too large for a row.
        let size = if i % 3 == 0 { 60 } else { 16_500 };
        let bytes = format!("{:x<size$}", format!("{name} {i} ")).into_bytes();
        hashes.push(sha256(&bytes));
        files.insert(sha256(&bytes), bytes);
    }
    let mut trees = BTreeMap::new();
    for i in 0..4 {
        let inner = hashes[i * 3..i * 3 + 3].to_vec();
        let bytes = tree(&inner, &"n".repeat(if i % 2 == 0 { 5 } else { 17_000 }));
        trees.insert(sha256(&bytes), inner);
        files.insert(sha256(&bytes), bytes);
    }
    let action = |i| sha256(format!("{name} action {i}").as_bytes());
    Goods {
        name,
        files,
        hashes,
        trees,
        actions: (0..10).map(action).collect(),
    }
}

/// Requests and rows.
type Used = [i64; 2];

struct Store {
    goods: &'static Goods,
    max: Used,
    max_puts: i64,
    database: RefCell<Database>,
    /// When each statement of the next batch runs.
    times: Arc<Mutex<VecDeque<i64>>>,
    seen: RefCell<Seen>,
}

#[derive(Default)]
struct Seen {
    /// The bytes, and when they came.
    bucket: BTreeMap<String, (Vec<u8>, i64)>,
    /// What each result body names.
    bodies: BTreeMap<Vec<u8>, BTreeSet<String>>,
    /// Files of served results, and until when they must stay.
    promised: BTreeMap<String, i64>,
    /// Goes up when an emptying ends every promise.
    epoch: i64,
    /// Now, and at any time in this seed.
    removed: Vec<&'static str>,
    ever_removed: BTreeSet<&'static str>,

    // The rest is as of the last call.
    /// Every row's day of last use.
    used: BTreeMap<String, i64>,
    /// Every result's writer and content.
    results: BTreeMap<String, (String, Vec<u8>)>,
    emptying: bool,
    month: Used,
    /// By who and day.
    usage: BTreeMap<(String, i64), Used>,
}

struct World {
    random: Cell<u32>,
    now: Cell<i64>,
    /// The clock may be set back.
    latest: Cell<i64>,
    calm: Cell<bool>,
    failure: RefCell<Option<String>>,
    stores: [Store; 2],
}

/// What a scheduler and a test know of a task.
#[derive(Default)]
struct Flags {
    slow: Cell<bool>,
    faulted: Cell<bool>,
    /// Its last request met a limit on requests with a tenth on top.
    over: Cell<bool>,
    /// When its request stored an object that may still wait for its row.
    stored: Cell<Option<i64>>,
}

type Job = Pin<Box<dyn Future<Output = ()>>>;

/// Mulberry32.
fn random(state: &Cell<u32>) -> f64 {
    state.set(state.get().wrapping_add(0x6d2b_79f5));
    let state = state.get();
    let mut t = (state ^ (state >> 15)).wrapping_mul(1 | state);
    t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
    f64::from(t ^ (t >> 14)) / 2_f64.powi(32)
}

impl World {
    fn new(seed: u32) -> Self {
        let state = Cell::new(seed.wrapping_mul(0x9e37_79b9));
        // A few dozen requests, writes and large uploads, or none of them too many.
        let limit = |low| if random(&state) < 0.5 { 1_000_000_000 } else { low };
        let stores = [0, 1].map(|number| {
            let times = Arc::new(Mutex::new(VecDeque::new()));
            let next = Arc::clone(&times);
            let clock = Box::new(move || next.lock().unwrap().pop_front().unwrap_or(0));
            let mut database = Database::open(Path::new(":memory:"), clock).unwrap();
            database.migrate().unwrap();
            let bucket = BTreeMap::from([(FOREIGN.into(), (vec![0], 0))]);
            Store {
                goods: &GOODS[number],
                max: [limit(100_000), limit(100_000)],
                max_puts: limit(60),
                database: RefCell::new(database),
                times,
                seen: RefCell::new(Seen {
                    bucket,
                    ..Seen::default()
                }),
            }
        });
        World {
            random: state,
            now: Cell::new(START),
            latest: Cell::new(START),
            calm: Cell::new(false),
            failure: RefCell::default(),
            stores,
        }
    }

    fn random(&self) -> f64 {
        random(&self.random)
    }
    fn chance(&self, p: f64) -> bool {
        self.random() < p
    }
    fn below(&self, n: i64) -> i64 {
        (self.random() * n as f64) as i64
    }
    fn pick<'a, T>(&self, list: &'a [T]) -> &'a T {
        &list[self.below(list.len() as i64) as usize]
    }

    fn fail(&self, why: impl Into<String>) {
        let (days, seconds) = ((self.now.get() - START) / DAY, self.now.get() % DAY);
        let mut failure = self.failure.borrow_mut();
        failure.get_or_insert_with(|| format!("{} (day {days}, second {seconds})", why.into()));
    }
    fn failed(&self) -> bool {
        self.failure.borrow().is_some()
    }

    fn advance(&self, to: i64) {
        self.now.set(to);
        self.latest.set(self.latest.get().max(to));
    }

    /// Runs statements as one batch, moving the clock between them. A client's comes with who it is.
    fn batch(&self, store: &Store, stmts: Vec<Stmt>, client: Option<(&str, &Flags)>) -> Result<Done> {
        let mut times = vec![self.now.get(); stmts.len()];
        if stmts.len() > 1 && !self.calm.get() && self.chance(0.05) {
            let midnight = (self.now.get() / DAY + 1) * DAY;
            // Midnight passes before statement `falls`; now and then the clock is then set back.
            let falls = self.below(stmts.len() as i64) as usize;
            let back = if self.chance(0.3) { falls + 1 } else { stmts.len() };
            for (i, time) in times.iter_mut().enumerate() {
                *time = midnight + if (falls..back).contains(&i) { 1 } else { -1 };
            }
            self.advance(times.iter().copied().max().unwrap());
            self.now.set(times[times.len() - 1]);
        }
        let texts: Vec<_> = stmts.iter().map(|stmt| stmt.sql).collect();
        for sql in &texts {
            assert!(!sql.contains("'now'"), "a clock the test does not control: {sql}");
        }
        *store.times.lock().unwrap() = times.clone().into();
        let done = store.database.borrow_mut().batch(stmts);
        store.times.lock().unwrap().clear();
        let done = done?;
        let Some((who, flags)) = client else { return Ok(done) };
        // The figures are still those from before the batch.
        let seen = store.seen.borrow();
        flags
            .over
            .set(flags.over.get() || times.iter().any(|&time| is_over(store, &seen, 0, who, time, 11)));
        for ((sql, rows), time) in texts.iter().zip(&done.results).zip(times) {
            let tallies = sql.starts_with("UPDATE state SET requests = ") || sql.starts_with("INSERT INTO usage ");
            if rows.changes == 0 || tallies {
                continue;
            }
            let deed = sql.lines().next().unwrap_or_default();
            // A touch of files follows its result, whose own time decided.
            if sql.starts_with("UPDATE files SET ") && !sql.contains("hash = ?2") {
                continue;
            }
            if is_over(store, &seen, 1, who, time, 10) {
                self.fail(format!("a client wrote past the limit on rows: {deed}"));
            }
            // An object that is there already may still get its row.
            if sql.starts_with("INSERT INTO files (hash, key") {
                continue;
            }
            let tenths = if sql.starts_with("DELETE") { 11 } else { 10 };
            if is_over(store, &seen, 0, who, time, tenths) {
                self.fail(format!("a client wrote past the requests: {deed}"));
            }
        }
        Ok(done)
    }

    /// Looks at everything in a project after a call to its stores.
    fn check(&self, store: &Store) {
        let stmts = [
            "SELECT 1 FROM results r, json_each(r.files) j LEFT JOIN files f ON f.hash = j.value
                WHERE f.hash IS NULL OR f.used < r.used LIMIT 1",
            "SELECT hash, used, key FROM files",
            "SELECT hash, used, writer, body FROM results",
            "SELECT emptying, requests, rows, puts, puts_today, objects FROM state",
            "SELECT day, requests, rows, who FROM usage",
        ];
        let done = store.database.borrow_mut().batch(stmts.map(Stmt::new).into());
        let rows = done.unwrap().results.into_iter();
        let tables = rows.map(|one| one.rows.into_iter().map(|row| row.values).collect());
        let [broken, files, results, state, usage]: [Vec<Vec<Value>>; 5] =
            tables.collect::<Vec<_>>().try_into().unwrap();
        let mut guard = store.seen.borrow_mut();
        let seen = &mut *guard;

        if !broken.is_empty() {
            self.fail("a result names a file that is gone or older than itself");
        }
        let rows = files.iter().chain(&results);
        let present: BTreeMap<_, _> = rows.map(|row| (text(&row[0]), int(&row[1]))).collect();
        if seen.emptying {
            if present.keys().any(|hash| !seen.used.contains_key(hash)) {
                self.fail("something was stored during an emptying");
            }
        } else {
            let young = self.latest.get() / DAY - 1;
            for (hash, used) in &seen.used {
                let writer = seen.results.get(hash).map_or("", |(writer, _)| writer);
                if *used >= young && !present.contains_key(hash) && !seen.ever_removed.contains(writer) {
                    self.fail("a row went within 2 days of its last use");
                }
            }
        }
        seen.used = present;
        let result = |row: &Vec<Value>| match &row[3] {
            Value::Blob(body) => (text(&row[0]), (text(&row[2]), body.clone())),
            other => panic!("the body of a result is {other:?}"),
        };
        let results: BTreeMap<_, _> = results.iter().map(result).collect();
        for (hash, (writer, body)) in &seen.results {
            let replaced = results.get(hash).is_some_and(|(_, other)| other != body);
            if replaced && !seen.ever_removed.contains(writer.as_str()) {
                self.fail("a later result replaced the first");
            }
        }
        seen.results = results;
        let state: Vec<_> = state[0].iter().map(int).collect();
        let [emptying, requests, rows, puts, puts_today, objects] = state.try_into().unwrap();
        seen.emptying = emptying != 0;
        seen.month = [requests, rows];
        let used = |row: &Vec<Value>| ((text(&row[3]), int(&row[0])), [int(&row[1]), int(&row[2])]);
        seen.usage = usage.iter().map(used).collect();
        if puts > store.max_puts {
            self.fail("more large uploads than a month allows");
        }
        if puts_today > store.max_puts / 10 {
            self.fail("more large uploads than a day allows");
        }
        if objects < 0 {
            self.fail("fewer than no objects");
        }
        if seen.emptying {
            seen.promised.clear();
            seen.epoch += 1;
        }
        for row in &files {
            if row[2] != Value::Null && !seen.bucket.contains_key(&text(&row[2])) {
                self.fail("a row has no object");
            }
            if !store.goods.files.contains_key(&text(&row[0])) {
                self.fail("a file crossed from another project");
            }
        }
        seen.promised.retain(|_, until| *until >= self.now.get());
        if seen.promised.keys().any(|hash| !seen.used.contains_key(hash)) {
            self.fail("a file of a result served within a day is gone");
        }
    }
}

fn int(value: &Value) -> i64 {
    match value {
        Value::Int(number) => *number,
        other => panic!("{other:?} is no whole number"),
    }
}
fn text(value: &Value) -> String {
    match value {
        Value::Text(text) => text.clone(),
        other => panic!("{other:?} is no text"),
    }
}

/// Whether `who` has used up the month, the project's day or their own at `time`, on requests (0) or rows (1).
fn is_over(store: &Store, seen: &Seen, what: usize, who: &str, time: i64, tenths: i64) -> bool {
    let month = store.max[what];
    let day = |who: &str| seen.usage.get(&(who.into(), time / DAY)).map_or(0, |used| used[what]);
    seen.month[what] >= month * tenths / 10
        || day("*") >= month / 10 * tenths / 10
        || (who == "bob" && day(who) >= BOBS_DAY * tenths / 10)
}

/// A task: a client, a person or a timer.
#[derive(Clone)]
struct Actor {
    world: Rc<World>,
    flags: Rc<Flags>,
}

/// One project's stores in the hands of a task, for the timer or for the request of a client `who`.
#[derive(Clone)]
struct Port {
    actor: Actor,
    store: usize,
    who: Option<&'static str>,
}

impl Db for Port {
    async fn batch(&self, stmts: Vec<Stmt>) -> Result<Done> {
        let Actor { world, flags } = &self.actor;
        let client = self.who.map(|who| (who, &**flags));
        let deed = |store: &Store| world.batch(store, stmts, client);
        self.actor.call(self.store, deed).await
    }
}

impl Blobs for Port {
    type Body = Vec<u8>;
    async fn put(&self, key: &str, body: &mut Vec<u8>, sha256: [u8; 32]) -> Result<Stored> {
        let deed = |store: &Store| {
            if <[u8; 32]>::from(Sha256::digest(&body)) != sha256 {
                return Ok(Stored::WrongHash);
            }
            let now = self.actor.world.now.get();
            let object = (std::mem::take(body), now);
            store.seen.borrow_mut().bucket.insert(key.into(), object);
            self.actor.flags.stored.set(Some(now));
            Ok(Stored::Yes)
        };
        self.actor.call(self.store, deed).await
    }
    async fn get(&self, key: &str) -> Result<Option<(i64, Vec<u8>)>> {
        // Between a row and its object there is time for an eviction and a new upload.
        let Actor { world, flags } = &self.actor;
        flags.slow.set(flags.slow.get() || world.chance(0.5));
        let deed = |store: &Store| {
            let bytes = store.seen.borrow().bucket.get(key).map(|(bytes, _)| bytes.clone());
            Ok(bytes.map(|bytes| (bytes.len() as i64, bytes)))
        };
        self.actor.call(self.store, deed).await
    }
    async fn read(&self, body: &mut Vec<u8>) -> Result<Vec<u8>> {
        Ok(std::mem::take(body))
    }
    async fn delete(&self, keys: &[String]) -> Result<()> {
        let deed = |store: &Store| {
            store.seen.borrow_mut().bucket.retain(|key, _| !keys.contains(key));
            Ok(())
        };
        self.actor.call(self.store, deed).await
    }
    async fn list(&self, after: Option<&str>) -> Result<Page> {
        let deed = |store: &Store| {
            let seen = store.seen.borrow();
            let mut left = seen
                .bucket
                .iter()
                .filter(|(key, _)| after.is_none_or(|after| key.as_str() > after));
            let object = |(key, (_, uploaded)): (&String, &(_, i64))| Object {
                key: key.clone(),
                uploaded: *uploaded,
            };
            let objects: Vec<_> = left.by_ref().take(7).map(object).collect();
            let next = left.next().and(objects.last()).map(|last| last.key.clone());
            Ok(Page { objects, next })
        };
        self.actor.call(self.store, deed).await
    }
}

impl Outside for Actor {
    fn now(&self) -> i64 {
        self.world.now.get() * 1000
    }
    fn chance(&self) -> f64 {
        if !self.world.calm.get() && self.world.chance(0.5) {
            0.0001
        } else {
            1.0
        }
    }
    fn upload_id(&self) -> String {
        let [a, b, c, d] = [(); 4].map(|()| self.world.below(1 << 32));
        let (b, bb, c, cc) = (b >> 16, b & 0xffff, c >> 16, c & 0xffff);
        format!("{a:08x}-{b:04x}-{bb:04x}-{c:04x}-{cc:04x}{d:08x}")
    }
    /// The timer reports its errors here, and so does a read that finds an object missing.
    fn log(&self, error: bool, line: &str) {
        let expected = line.contains(r#""over_budget":true"#) || line.contains(r#""confirmed":"!""#);
        if error && !expected && !self.flags.faulted.get() {
            self.world.fail(line);
        }
    }
    async fn sleep(&self, _ms: u32) {
        unreachable!("only a fetch of keys sleeps")
    }
    async fn fetch(&self, _url: &str) -> Result<Vec<u8>> {
        unreachable!("only identity fetches")
    }
}

/// Lets everyone write.
struct As(&'static str);
impl Identify for As {
    async fn identify(&self, _login: Option<&str>, _config: &Config, _aud: Option<&str>) -> Result<Option<Identity>> {
        let own = (self.0 == "bob").then_some(BOBS_DAY);
        Ok(Some(Identity {
            name: "test".into(),
            access: Access::Write,
            who: self.0.into(),
            writer: if self.0 == "ci" { "" } else { self.0 }.into(),
            max_requests_day: own,
            max_rows_day: own,
        }))
    }
}

struct Reply {
    status: u16,
    bytes: Vec<u8>,
}

impl Actor {
    fn new(world: &Rc<World>) -> Self {
        let actor = Actor {
            world: Rc::clone(world),
            flags: Rc::default(),
        };
        actor.flags.slow.set(world.chance(0.2));
        actor
    }

    /// Every call to a store: wait to be scheduled, then perhaps fail, before or after the deed.
    async fn call<T>(&self, store: usize, deed: impl FnOnce(&Store) -> Result<T>) -> Result<T> {
        let mut waited = false;
        let scheduled = |_: &mut Context<'_>| match std::mem::replace(&mut waited, true) {
            true => Poll::Ready(()),
            false => Poll::Pending,
        };
        poll_fn(scheduled).await;
        let world = &self.world;
        let store = &world.stores[store];
        let faulty = !world.calm.get() && world.chance(0.01);
        let before = faulty && world.chance(0.5);
        self.flags.faulted.set(self.flags.faulted.get() || faulty);
        let injected = || Err(Error("injected".into()));
        if before {
            return injected();
        }
        let done = deed(store)?;
        world.check(store);
        if faulty { injected() } else { Ok(done) }
    }

    /// Both projects, for the timer or for the request of a client `who`.
    fn site(&self, who: Option<&'static str>) -> Site<Port, Port> {
        let project = |(number, store): (usize, &Store)| {
            let config = json!({
                "max_bytes": 150_000, "max_requests": store.max[0], "max_rows": store.max[1],
                "max_puts": store.max_puts, "removed": store.seen.borrow().removed,
            });
            let port = Port {
                actor: self.clone(),
                store: number,
                who,
            };
            let name = store.goods.name;
            (name.into(), open(name, &config, &DEFAULTS, port.clone(), port))
        };
        Site {
            host: None,
            projects: self.world.stores.iter().enumerate().map(project).collect(),
        }
    }

    async fn send(&self, store: usize, path: &str, body: Option<&[u8]>) -> Reply {
        let Actor { world, flags } = self;
        let removed = world.stores[store].seen.borrow().removed.clone();
        // Some write without a farm, as before there was one.
        let mut clients = vec!["ci"];
        clients.extend(MEMBERS.iter().filter(|name| !removed.contains(name)));
        let who = *world.pick(&clients);
        let site = self.site(Some(who));
        let full_path = format!("/{}/{path}", world.stores[store].goods.name);
        let length = body.map(|body| body.len().to_string());
        let head = Head {
            method: if body.is_some() { "PUT" } else { "GET" },
            path: &full_path,
            login: None,
            length: length.as_deref(),
        };
        flags.over.set(false);
        let mut body = body.unwrap_or_default().to_vec();
        let served = serve(&site, &(), head, &mut body, &As(who), self).await;
        let writer = served.headers.iter().find(|(name, _)| *name == "X-Stockhand-Writer");
        if writer.is_some_and(|(_, writer)| removed.contains(&writer.as_str())) {
            world.fail("a result of a removed member was served or kept");
        }
        flags.stored.set(None);
        let status = served.status;
        let bytes = match served.body {
            Some(Body::Bytes(bytes) | Body::Stream(_, bytes)) => bytes,
            None => vec![],
        };
        let fine = match status {
            503 => flags.faulted.get(),
            status => [200, 404, 409, 507].contains(&status),
        };
        if !fine {
            let said = String::from_utf8_lossy(&bytes);
            world.fail(format!("{full_path} answered {status}: {said}"));
        }
        Reply { status, bytes }
    }

    /// An action was run: its files go up, then its result. Now and then a client forgets a file.
    async fn build(self, number: usize) {
        let Actor { world, flags } = &self;
        let store = &world.stores[number];
        let (start, epoch) = (world.now.get(), store.seen.borrow().epoch);
        let files: Vec<_> = (0..=world.below(3))
            .map(|_| world.pick(&store.goods.hashes).clone())
            .collect();
        let mut trees = vec![];
        if world.chance(0.4) {
            let all: Vec<_> = store.goods.trees.keys().cloned().collect();
            trees.push(world.pick(&all).clone());
        }
        let inner = trees.iter().flat_map(|hash| &store.goods.trees[hash]);
        let needed: BTreeSet<_> = files.iter().chain(&trees).chain(inner).cloned().collect();
        let mut order: Vec<_> = needed.iter().collect();
        for i in (1..order.len()).rev() {
            order.swap(i, world.below(i as i64 + 1) as usize);
        }
        let mut complete = true;
        for hash in order {
            let bytes = &store.goods.files[hash];
            let sent =
                !world.chance(0.05) && self.send(number, &format!("cas/{hash}"), Some(bytes)).await.status == 200;
            complete &= sent;
        }
        let body = action_result(&files, &trees, &world.random().to_string());
        store.seen.borrow_mut().bodies.insert(body.clone(), needed);
        let action = world.pick(&store.goods.actions);
        let status = self.send(number, &format!("ac/{action}"), Some(&body)).await.status;
        let seen = store.seen.borrow();
        let sound = !flags.faulted.get() && epoch == seen.epoch && world.now.get() - start < DAY;
        // The clock may be set back by 2 seconds.
        let marked = seen.used.get(action).is_some_and(|used| *used >= (start - 2) / DAY);
        if status == 200 && sound && seen.ever_removed.is_empty() && !marked {
            world.fail("a result was taken or kept, and is not marked as used");
        }
        if status == 409 && complete && sound {
            world.fail("a result was refused though all its files were sent within a day");
        }
    }

    /// A build that hits: the result, then its files, soon or much later.
    async fn read(self, number: usize) {
        let Actor { world, flags } = &self;
        let store = &world.stores[number];
        // From before the request: counting it may take long after the result was read.
        let (until, epoch) = (world.now.get() + DAY, store.seen.borrow().epoch);
        let action = world.pick(&store.goods.actions);
        let result = self.send(number, &format!("ac/{action}"), None).await;
        if result.status != 200 {
            return;
        }
        let Some(files) = store.seen.borrow().bodies.get(&result.bytes).cloned() else {
            return world.fail("a result came back changed");
        };
        if epoch != store.seen.borrow().epoch {
            return;
        }
        let promises = files.iter().map(|hash| (hash.clone(), until));
        store.seen.borrow_mut().promised.extend(promises);
        for hash in &files {
            flags.faulted.set(false);
            let status = self.fetch_file(number, hash).await;
            // A tenth above the limit, files are refused too, but they must still be there.
            if status == 200 || (status == 507 && flags.over.get()) {
                continue;
            }
            if !flags.faulted.get() && world.now.get() < until && epoch == store.seen.borrow().epoch {
                world.fail(format!("a file of a result served within a day answered {status}"));
            }
        }
    }

    async fn fetch_file(&self, store: usize, hash: &str) -> u16 {
        let file = self.send(store, &format!("cas/{hash}"), None).await;
        if file.status == 200 && sha256(&file.bytes) != hash {
            self.world.fail("a file came back changed");
        }
        file.status
    }

    /// A download of a file that eviction would take next.
    async fn fetch_cold(self, number: usize) {
        let store = &self.world.stores[number];
        let coldest = {
            let seen = store.seen.borrow();
            let files = seen
                .used
                .iter()
                .filter(|(hash, _)| store.goods.files.contains_key(*hash));
            let coldest = files.min_by_key(|(_, used)| (**used, self.world.below(1 << 32)));
            coldest.map(|(hash, _)| hash.clone())
        };
        if let Some(hash) = coldest {
            self.fetch_file(number, &hash).await;
        }
    }

    async fn trespass(self, store: usize) {
        let world = &self.world;
        let other = &world.stores[1 - store].goods;
        let path = match world.chance(0.5) {
            true => format!("cas/{}", world.pick(&other.hashes)),
            false => format!("ac/{}", world.pick(&other.actions)),
        };
        if self.send(store, &path, None).await.status == 200 {
            world.fail("one project served what another stored");
        }
    }

    async fn tick(self) {
        tick(&self.site(None), &self).await;
    }

    /// Something done behind the program's back.
    async fn sql(self, store: usize, stmt: Stmt) {
        // It may meet an injected fault, and then nothing is lost.
        let _ = self
            .call(store, |store| self.world.batch(store, vec![stmt], None))
            .await;
    }

    /// Others use the cache too: from below the limit of the month or of the day to more than a tenth above it, or
    /// back.
    async fn spend(self, store: usize) {
        let world = &self.world;
        let what = world.below(2) as usize;
        let used = world.stores[store].max[what] * (25 + world.below(12)) / 30;
        let stmt = if world.chance(0.5) {
            Stmt::new(["UPDATE state SET requests = ?1", "UPDATE state SET rows = ?1"][what]).bind(used)
        } else {
            let sql = [
                "INSERT INTO usage (who, day, requests) VALUES ('*', ?1, ?2)
                    ON CONFLICT DO UPDATE SET requests = excluded.requests",
                "INSERT INTO usage (who, day, rows) VALUES ('*', ?1, ?2)
                    ON CONFLICT DO UPDATE SET rows = excluded.rows",
            ];
            Stmt::new(sql[what]).bind(world.now.get() / DAY).bind(used / 10)
        };
        self.clone().sql(store, stmt).await;
    }
}

/// A person removes a member, or lets them back in.
fn change(world: &World, store: usize) {
    let seen = &mut *world.stores[store].seen.borrow_mut();
    seen.removed = match seen.removed.is_empty() {
        true => vec![*world.pick(&MEMBERS)],
        false => vec![],
    };
    seen.ever_removed.extend(&seen.removed);
}

/// Lets a task go on until it next waits for a store. Whether it ended.
fn step(job: &mut Job) -> bool {
    let waker = Waker::noop();
    job.as_mut().poll(&mut Context::from_waker(waker)).is_ready()
}

/// Runs one seed. Returns the first broken promise, if there is one.
fn race(seed: u32, steps: u32) -> Option<String> {
    let world = Rc::new(World::new(seed));
    let mut tasks: Vec<(Rc<Flags>, Job)> = vec![];
    for _ in 0..steps {
        if world.failed() {
            break;
        }
        let ahead = if world.chance(0.005) {
            world.below(4 * DAY)
        } else if world.chance(0.02) {
            world.below(12 * HOUR)
        } else {
            world.below(600)
        };
        world.advance(world.now.get() + ahead);
        // No upload waits a day for its row: a Worker is long dead by then, and so is a connection. Everything else may.
        let long_ago = world.latest.get() - 20 * HOUR;
        tasks.retain(|(flags, _)| flags.stored.get().is_none_or(|stored| stored >= long_ago));

        let store = world.below(2) as usize;
        if tasks.len() < 4 || (tasks.len() < 16 && world.chance(0.2)) {
            let actor = Actor::new(&world);
            let flags = Rc::clone(&actor.flags);
            let roll = world.random();
            let mut job: Job = if roll < 0.35 {
                Box::pin(actor.build(store))
            } else if roll < 0.6 {
                Box::pin(actor.read(store))
            } else if roll < 0.75 {
                Box::pin(actor.fetch_cold(store))
            } else if roll < 0.78 {
                Box::pin(actor.trespass(store))
            } else if roll < 0.8 {
                Box::pin(actor.sql(store, Stmt::new("UPDATE state SET emptying = 1")))
            } else if roll < 0.83 {
                Box::pin(actor.spend(store))
            } else if roll < 0.84 {
                change(&world, store);
                continue;
            } else {
                Box::pin(actor.tick())
            };
            if !step(&mut job) {
                tasks.push((flags, job));
            }
            continue;
        }
        let at = world.below(tasks.len() as i64) as usize;
        if tasks[at].0.slow.get() && world.chance(0.97) {
            continue;
        }
        if world.chance(0.003) || step(&mut tasks[at].1) {
            drop(tasks.remove(at));
        }
    }

    // Let every task end, wait a quiet day, and run the timer once.
    world.calm.set(true);
    while !tasks.is_empty() && !world.failed() {
        let at = world.below(tasks.len() as i64) as usize;
        if step(&mut tasks[at].1) {
            drop(tasks.remove(at));
        }
    }
    world.advance(world.now.get() + 25 * HOUR);
    let mut last: Job = Box::pin(Actor::new(&world).tick());
    while !world.failed() && !step(&mut last) {}
    for store in &world.stores {
        let keys = "SELECT key FROM files WHERE key IS NOT NULL ORDER BY key";
        let done = store.database.borrow_mut().batch(vec![Stmt::new(keys)]).unwrap();
        let mut keys: BTreeSet<_> = done.results[0].rows.iter().map(|row| text(&row.values[0])).collect();
        let seen = store.seen.borrow();
        if !seen.bucket.contains_key(FOREIGN) {
            world.fail("the sweep took an object that is not the cache's");
        }
        let mut writers = seen.results.values().map(|(writer, _)| writer.as_str());
        if writers.any(|writer| seen.removed.contains(&writer)) {
            world.fail("a removed member's results are still there after a quiet day");
        }
        keys.insert(FOREIGN.into());
        if !keys.iter().eq(seen.bucket.keys()) {
            world.fail("after a quiet day the bucket holds a stray");
        }
    }
    world.failure.take()
}

fn main() -> ExitCode {
    let numbers = std::env::args().skip(1).map(|word| word.parse());
    let Ok([seeds, steps]) = <[u32; 2]>::try_from(numbers.flatten().collect::<Vec<_>>()) else {
        eprintln!("usage: race <seeds> <steps>");
        return ExitCode::from(2);
    };
    for seed in 1..=seeds {
        if let Some(why) = race(seed, steps) {
            println!("seed {seed}: {why}");
            return ExitCode::FAILURE;
        }
    }
    println!("holds over {seeds} seeds of {steps} steps");
    ExitCode::SUCCESS
}
