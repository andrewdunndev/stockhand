//! The few cases that need one exact order of the calls to the stores, or midnight between two statements. The race
//! meets them too rarely, and a test over HTTP has no hand in that order. As in `test/scripted.test.ts`.
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::pin::pin;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};
use stockhand_core::app::{Defaults, Head, Served, Site, open, serve};
use stockhand_core::cache::sha256;
use stockhand_core::config::Config;
use stockhand_core::identity::{Access, Identify, Identity};
use stockhand_core::{Blobs, Db, Done, Outside, Page, Result, Stmt, Stored, Value};
use stockhand_local::database::Database;
use stockhand_local::outside::World;

const DEFAULTS: Defaults = Defaults {
    max_bytes: 1_000_000_000,
    max_puts: 1_000_000,
    max_requests: 1_000_000,
    max_rows: 1_000_000,
};
const ACTION: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The day on which a statement runs: of batch `n`, counted from 1, statement `i`, and its text.
type Days = Box<dyn Fn(usize, usize, &str) -> i64>;

/// Project one's stores in memory, whose calls end at once.
#[derive(Clone)]
struct Stores(Rc<Inner>);
struct Inner {
    database: RefCell<Database>,
    /// When each of the next statements runs. After them it is today.
    times: Arc<Mutex<VecDeque<i64>>>,
    objects: RefCell<BTreeMap<String, Vec<u8>>>,
    config: RefCell<Json>,
    days: RefCell<Option<Days>>,
    /// Batches of more than one statement since `days` was set.
    batches: Cell<usize>,
    /// Done once, just before the next such batch.
    before: RefCell<Option<Box<dyn FnOnce()>>>,
}

fn today() -> i64 {
    World::default().now() / 86_400_000
}

fn stores() -> Stores {
    let times = Arc::new(Mutex::new(VecDeque::new()));
    let next = Arc::clone(&times);
    let clock = Box::new(move || next.lock().unwrap().pop_front().unwrap_or(today() * 86_400));
    let mut database = Database::open(Path::new(":memory:"), clock).unwrap();
    database.migrate().unwrap();
    Stores(Rc::new(Inner {
        database: RefCell::new(database),
        times,
        objects: RefCell::default(),
        config: RefCell::new(json!({})),
        days: RefCell::default(),
        batches: Cell::new(0),
        before: RefCell::default(),
    }))
}

impl Db for Stores {
    async fn batch(&self, stmts: Vec<Stmt>) -> Result<Done> {
        if stmts.len() > 1 {
            let before = self.0.before.take();
            if let Some(before) = before {
                before();
            }
            self.0.batches.update(|n| n + 1);
            if let Some(days) = &*self.0.days.borrow() {
                let time = |(i, stmt): (usize, &Stmt)| days(self.0.batches.get(), i, stmt.sql) * 86_400;
                *self.0.times.lock().unwrap() = stmts.iter().enumerate().map(time).collect();
            }
        }
        self.0.database.borrow_mut().batch(stmts)
    }
}

impl Blobs for Stores {
    type Body = Vec<u8>;
    async fn put(&self, key: &str, body: &mut Vec<u8>, sha256: [u8; 32]) -> Result<Stored> {
        if <[u8; 32]>::from(Sha256::digest(&body)) != sha256 {
            return Ok(Stored::WrongHash);
        }
        self.0.objects.borrow_mut().insert(key.into(), std::mem::take(body));
        Ok(Stored::Yes)
    }
    async fn get(&self, key: &str) -> Result<Option<(i64, Vec<u8>)>> {
        let body = self.0.objects.borrow().get(key).cloned();
        Ok(body.map(|body| (body.len() as i64, body)))
    }
    async fn read(&self, body: &mut Vec<u8>) -> Result<Vec<u8>> {
        Ok(std::mem::take(body))
    }
    async fn delete(&self, keys: &[String]) -> Result<()> {
        self.0.objects.borrow_mut().retain(|key, _| !keys.contains(key));
        Ok(())
    }
    async fn list(&self, _after: Option<&str>) -> Result<Page> {
        unreachable!("only the timer lists")
    }
}

/// The world without a log. Nothing is counted by chance.
struct Quiet;
impl Outside for Quiet {
    fn now(&self) -> i64 {
        World::default().now()
    }
    fn chance(&self) -> f64 {
        1.0
    }
    fn upload_id(&self) -> String {
        World::default().upload_id()
    }
    fn log(&self, _error: bool, _line: &str) {}
    async fn sleep(&self, _ms: u32) {
        unreachable!("only a fetch of keys sleeps")
    }
    async fn fetch(&self, _url: &str) -> Result<Vec<u8>> {
        unreachable!("only identity fetches")
    }
}

/// Lets everyone write: a farm member, or with '' a job outside a farm.
struct As(&'static str);
impl Identify for As {
    async fn identify(&self, _login: Option<&str>, _config: &Config, _aud: Option<&str>) -> Result<Option<Identity>> {
        Ok(Some(Identity {
            name: format!("job of {}", self.0),
            access: Access::Write,
            who: if self.0.is_empty() { "ci" } else { self.0 }.into(),
            writer: self.0.into(),
            max_requests_day: None,
            max_rows_day: None,
        }))
    }
}

/// The result of a future that never waits.
fn now<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(done) => done,
        Poll::Pending => panic!("nothing here waits"),
    }
}

impl Stores {
    fn ask(&self, who: &'static str, method: &str, path: &str, mut body: Vec<u8>) -> Served<Vec<u8>> {
        let project = open("one", &self.0.config.borrow(), &DEFAULTS, self.clone(), self.clone());
        let site = Site {
            host: None,
            projects: BTreeMap::from([("one".into(), project)]),
        };
        let (path, length) = (format!("/one/{path}"), body.len().to_string());
        let head = Head {
            method,
            path: &path,
            login: None,
            length: Some(&length),
        };
        now(serve(&site, head, &mut body, &As(who), &Quiet))
    }
    fn get(&self, path: &str) -> u16 {
        self.ask("", "GET", path, vec![]).status
    }
    /// Stores a file. Returns its hash.
    fn store(&self, bytes: &[u8]) -> String {
        let hash = sha256(bytes);
        let stored = self.ask("", "PUT", &format!("cas/{hash}"), bytes.into());
        assert_eq!(stored.status, 200);
        hash
    }
    fn put_result(&self, who: &'static str, body: &[u8]) -> Served<Vec<u8>> {
        let served = self.ask(who, "PUT", &format!("ac/{ACTION}"), body.into());
        assert_eq!(served.status, 200);
        served
    }
    /// A result that names a new file with these bytes.
    fn result(&self, bytes: &[u8]) -> Vec<u8> {
        action_result(&self.store(bytes))
    }
    /// Runs one statement, behind the program's back. Returns its rows.
    fn sql(&self, sql: &'static str, values: &[Value]) -> Vec<Vec<Value>> {
        let values = values.to_vec();
        let done = self.0.database.borrow_mut().batch(vec![Stmt { sql, values }]);
        let rows = done.unwrap().results.remove(0).rows;
        rows.into_iter().map(|row| row.values).collect()
    }
}

/// An ActionResult with one output file, `out`.
fn action_result(hash: &str) -> Vec<u8> {
    let field = |number: u8, parts: &[&[u8]]| {
        let bytes = parts.concat();
        [&[number * 8 + 2, u8::try_from(bytes.len()).unwrap()], &bytes[..]].concat()
    };
    let digest = field(1, &[hash.as_bytes()]);
    field(2, &[&field(1, &[b"out"]), &field(2, &[&digest])])
}

/// The farm members that wrote and confirmed a result, as the answer names them.
fn by(served: &Served<Vec<u8>>) -> [Option<&str>; 2] {
    ["X-Stockhand-Writer", "X-Stockhand-Confirmed"].map(|name| {
        let header = served.headers.iter().find(|(header, _)| *header == name);
        header.map(|(_, value)| value.as_str())
    })
}

mod midnight_inside_the_batch_that_touches_a_result {
    use super::*;

    /// A result and its file, both last used yesterday.
    fn yesterday() -> Stores {
        let stores = stores();
        stores.put_result("", &stores.result(b"a"));
        stores.sql("UPDATE results SET used = used - 1", &[]);
        stores.sql("UPDATE files SET used = used - 1", &[]);
        stores.0.batches.set(0);
        stores
    }

    #[test]
    fn serves_the_result_only_with_the_new_day_for_its_files_too() {
        let stores = yesterday();
        let days = |n, i, _: &str| today() + i64::from(n > 1 || i >= 2);
        stores.0.days.replace(Some(Box::new(days)));
        assert_eq!(stores.get(&format!("ac/{ACTION}")), 200);
        let used = stores.sql("SELECT r.used, f.used FROM results r, files f", &[]);
        assert_eq!(used, [[Value::Int(today() + 1), Value::Int(today() + 1)]]);
    }

    #[test]
    fn gives_up_with_a_miss_when_the_clock_jumps_back_and_forth() {
        let stores = yesterday();
        let days = |n, i, _: &str| {
            assert!(n <= 20, "no end");
            today() + i64::from(i >= 2)
        };
        stores.0.days.replace(Some(Box::new(days)));
        assert_eq!(stores.get(&format!("ac/{ACTION}")), 404);
        assert_eq!(stores.0.batches.get(), 3);
    }
}

#[test]
fn keeps_a_lost_objects_row_when_midnight_opens_the_limit_only_after_its_results_had_to_stay() {
    let stores = stores();
    stores
        .0
        .config
        .replace(json!({ "max_requests": 1000, "max_rows": 2000 }));
    let file = stores.store(&[b'.'; 20_000]);
    stores.put_result("", &action_result(&file));
    stores.0.objects.borrow_mut().clear();
    stores.sql(
        "INSERT INTO usage (who, day, rows) VALUES ('*', unixepoch() / 86400, 200)",
        &[],
    );
    let days = |_, _, sql: &str| today() + i64::from(sql.starts_with("DELETE FROM files"));
    stores.0.days.replace(Some(Box::new(days)));
    assert_eq!(stores.get(&format!("cas/{file}")), 404);
    assert_eq!(stores.sql("SELECT hash FROM results", &[]), [[ACTION.into()]]);
    assert_eq!(stores.sql("SELECT hash FROM files", &[]), [[file.into()]]);
}

mod a_farm {
    use super::*;

    #[test]
    fn compares_also_when_the_first_result_comes_in_the_middle_of_the_seconds_upload() {
        let stores = stores();
        let (first, later) = (stores.result(b"a"), stores.result(b"b"));
        let other = stores.clone();
        stores.0.before.replace(Some(Box::new(move || {
            other.put_result("ann", &first);
        })));
        assert_eq!(by(&stores.put_result("bob", &later)), [Some("ann"), Some("!")]);
    }

    #[test]
    fn does_not_confirm_another_result_that_took_the_place_of_the_compared_one() {
        let stores = stores();
        let (first, later) = (stores.result(b"a"), stores.result(b"b"));
        stores.put_result("ann", &first);
        let (other, body) = (stores.clone(), Value::Blob(later.clone()));
        stores.0.before.replace(Some(Box::new(move || {
            other.sql("UPDATE results SET body = ?1", &[body]);
        })));
        assert_eq!(by(&stores.put_result("bob", &first)), [Some("ann"), None]);
        let rows = stores.sql("SELECT body, confirmed FROM results", &[]);
        assert_eq!(rows, [[Value::Blob(later), "".into()]]);
    }
}
