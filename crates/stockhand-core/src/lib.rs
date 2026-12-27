//! The rules of the cache, without any I/O of their own: a database, a store for large files and the world outside
//! come in through traits. The modules have the names of the files in `src/` that they are ported from, but `lookup`,
//! `upload` and `upstream` are only for a site.
#![allow(async_fn_in_trait)] // The traits ask for no `Send`: nothing in a Worker has it.

pub mod app;
pub mod cache;
pub mod config;
pub mod identity;
pub mod lookup;
mod result;
mod sql;
pub mod upload;
pub mod upstream;
pub mod usage;

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::Value as Json;

/// What went wrong, for the log.
#[derive(Clone, Debug)]
pub struct Error(pub String);
pub type Result<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Makes an error out of any other.
pub fn failed(error: impl fmt::Display) -> Error {
    Error(error.to_string())
}

/// Also after a panic of whoever had it.
pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl From<i64> for Value {
    fn from(value: i64) -> Self {
        Value::Int(value)
    }
}
impl From<&str> for Value {
    fn from(value: &str) -> Self {
        Value::Text(value.into())
    }
}
impl From<String> for Value {
    fn from(value: String) -> Self {
        Value::Text(value)
    }
}
impl From<&[u8]> for Value {
    fn from(value: &[u8]) -> Self {
        Value::Blob(value.into())
    }
}
impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(value: Option<T>) -> Self {
        value.map_or(Value::Null, Into::into)
    }
}
/// As D1 gives it: bytes are a list of numbers.
impl From<Value> for Json {
    fn from(value: Value) -> Self {
        match value {
            Value::Null => Json::Null,
            Value::Int(number) => number.into(),
            Value::Real(number) => number.into(),
            Value::Text(text) => text.into(),
            Value::Blob(bytes) => bytes.into(),
        }
    }
}

/// One statement and the values for ?1, ?2 and so on.
#[derive(Clone, Debug)]
pub struct Stmt {
    pub sql: &'static str,
    pub values: Vec<Value>,
}

impl Stmt {
    pub fn new(sql: &'static str) -> Self {
        Stmt { sql, values: vec![] }
    }
    pub fn bind(mut self, value: impl Into<Value>) -> Self {
        self.values.push(value.into());
        self
    }
}

#[derive(Clone, Debug)]
pub struct Row {
    /// Shared by all rows of a statement.
    pub names: Arc<[String]>,
    pub values: Vec<Value>,
}

impl Row {
    fn get(&self, column: &str) -> &Value {
        let at = self.names.iter().position(|name| name == column);
        at.and_then(|at| self.values.get(at)).unwrap_or(&Value::Null)
    }
    /// 0 if it is no number.
    fn int(&self, column: &str) -> i64 {
        match self.get(column) {
            Value::Int(number) => *number,
            Value::Real(number) => *number as i64,
            _ => 0,
        }
    }
    fn is(&self, column: &str) -> bool {
        self.int(column) != 0
    }
    fn text(&self, column: &str) -> Option<&str> {
        match self.get(column) {
            Value::Text(text) => Some(text),
            _ => None,
        }
    }
    fn bytes(&self, column: &str) -> Option<&[u8]> {
        match self.get(column) {
            Value::Blob(bytes) => Some(bytes),
            _ => None,
        }
    }
}
impl From<Row> for Json {
    fn from(row: Row) -> Self {
        let values = row.values.into_iter().map(Json::from);
        Json::Object(row.names.iter().cloned().zip(values).collect())
    }
}

/// What one statement did.
#[derive(Clone, Debug)]
pub struct Rows {
    pub rows: Vec<Row>,
    pub changes: i64,
    /// Rows as the month's limit counts them: what D1 bills, and in SQLite the changes.
    pub written: i64,
}

pub struct Done {
    pub results: Vec<Rows>,
    /// The bytes of the database.
    pub size: i64,
}

pub trait Db {
    /// The only way to the database. One transaction: the statements run in order, and one that fails undoes all.
    async fn batch(&self, stmts: Vec<Stmt>) -> Result<Done>;
}

pub enum Stored {
    Yes,
    WrongHash,
    NoSpace,
}

pub struct Object {
    pub key: String,
    /// In seconds.
    pub uploaded: i64,
}

pub struct Page {
    pub objects: Vec<Object>,
    /// Where the next page goes on, if there is one.
    pub next: Option<String>,
}

pub trait Blobs {
    /// A stream that the core only passes on, from a client or to one.
    type Body;
    /// Stores the bytes only if they have this SHA-256, and then so that a crash cannot lose them.
    async fn put(&self, key: &str, body: &mut Self::Body, sha256: [u8; 32]) -> Result<Stored>;
    async fn get(&self, key: &str) -> Result<Option<(i64, Self::Body)>>;
    /// Reads all of it into memory. The core has looked at its size before.
    async fn read(&self, body: &mut Self::Body) -> Result<Vec<u8>>;
    /// A key that is not there is no error.
    async fn delete(&self, keys: &[String]) -> Result<()>;
    /// In the order of the keys' bytes.
    async fn list(&self, after: Option<&str>) -> Result<Page>;
}

pub trait Outside {
    /// Milliseconds since 1970.
    fn now(&self) -> i64;
    /// From 0 up to, but not with, 1.
    fn chance(&self) -> f64;
    /// A random UUID.
    fn upload_id(&self) -> String;
    fn log(&self, error: bool, line: &str);
    async fn sleep(&self, ms: u32);
    /// The body of an answer with a status of 2xx, within `identity::KEYS_TIMEOUT`. Follows no redirect.
    async fn fetch(&self, url: &str) -> Result<Vec<u8>>;
}
