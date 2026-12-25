//! Stores in memory whose calls end at once, for cases that need one exact order of them.
#![allow(dead_code, reason = "no test file uses all of it")]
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
use stockhand_test::action_result;

pub const DEFAULTS: Defaults = Defaults {
    max_bytes: 1_000_000_000,
    max_puts: 1_000_000,
    max_requests: 1_000_000,
    max_rows: 1_000_000,
};
pub const ACTION: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The day on which a statement runs: of batch `n`, counted from 1, statement `i`, and its text.
pub type Days = Box<dyn Fn(usize, usize, &str) -> i64>;

/// Project one's stores in memory, whose calls end at once.
#[derive(Clone)]
pub struct Stores(pub Rc<Inner>);
pub struct Inner {
    pub database: RefCell<Database>,
    /// When each of the next statements runs. After them it is today.
    pub times: Arc<Mutex<VecDeque<i64>>>,
    pub objects: RefCell<BTreeMap<String, Vec<u8>>>,
    pub config: RefCell<Json>,
    pub days: RefCell<Option<Days>>,
    /// Batches of more than one statement since `days` was set.
    pub batches: Cell<usize>,
    /// Done once, just before the next such batch.
    pub before: RefCell<Option<Box<dyn FnOnce()>>>,
}

pub fn today() -> i64 {
    World::default().now() / 86_400_000
}

pub fn stores() -> Stores {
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
#[derive(Clone)]
pub struct Quiet;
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
pub struct As(pub &'static str);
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
pub fn now<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(done) => done,
        Poll::Pending => panic!("nothing here waits"),
    }
}

impl Stores {
    pub fn ask(&self, who: &'static str, method: &str, path: &str, mut body: Vec<u8>) -> Served<Vec<u8>> {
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
        now(serve(&site, &(), head, &mut body, &As(who), &Quiet))
    }
    pub fn get(&self, path: &str) -> u16 {
        self.ask("", "GET", path, vec![]).status
    }
    /// Stores a file. Returns its hash.
    pub fn store(&self, bytes: &[u8]) -> String {
        let hash = sha256(bytes);
        let stored = self.ask("", "PUT", &format!("cas/{hash}"), bytes.into());
        assert_eq!(stored.status, 200);
        hash
    }
    pub fn put_result(&self, who: &'static str, body: &[u8]) -> Served<Vec<u8>> {
        let served = self.ask(who, "PUT", &format!("ac/{ACTION}"), body.into());
        assert_eq!(served.status, 200);
        served
    }
    /// A result that names a new file with these bytes.
    pub fn result(&self, bytes: &[u8]) -> Vec<u8> {
        action_result(&[self.store(bytes)], &[], "")
    }
    /// Runs one statement, behind the program's back. Returns its rows.
    pub fn sql(&self, sql: &'static str, values: &[Value]) -> Vec<Vec<Value>> {
        let values = values.to_vec();
        let done = self.0.database.borrow_mut().batch(vec![Stmt { sql, values }]);
        let rows = done.unwrap().results.remove(0).rows;
        rows.into_iter().map(|row| row.values).collect()
    }
}

/// The farm members that wrote and confirmed a result, as the answer names them.
pub fn by(served: &Served<Vec<u8>>) -> [Option<&str>; 2] {
    ["X-Stockhand-Writer", "X-Stockhand-Confirmed"].map(|name| {
        let header = served.headers.iter().find(|(header, _)| *header == name);
        header.map(|(_, value)| value.as_str())
    })
}
