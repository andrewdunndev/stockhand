use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering::Relaxed};
use std::time::Duration;

use rusqlite::functions::FunctionFlags;
use rusqlite::limits::Limit;
use rusqlite::types::{Value as Sql, ValueRef};
use rusqlite::{Connection, Statement, TransactionBehavior, params_from_iter};
use stockhand_core::{Db, Done, Error, Result, Row, Rows, Stmt, Value, failed};
use tokio::sync::Mutex;
use tokio::task::spawn_blocking;
use tokio::time::timeout;

/// In order. A database's `user_version` is the number of those that it has.
const MIGRATIONS: [&str; 3] = [
    include_str!("../../../migrations/0001_init.sql"),
    include_str!("../../../migrations/0002_limits.sql"),
    include_str!("../migrations/site.sql"),
];
/// How long a request waits for those before it.
const WAIT: Duration = Duration::from_secs(5);

/// Gives the seconds since 1970.
pub type Clock = Box<dyn Fn() -> i64 + Send>;

/// One project's database, for one user at a time.
pub struct Database {
    connection: Connection,
    clock: Clock,
    /// What `unixepoch()` gives until the next statement begins.
    now: Arc<AtomicI64>,
}

impl Database {
    /// Opens a file, or with `:memory:` none, and makes it if it is not there.
    pub fn open(path: &Path, clock: Clock) -> Result<Self> {
        Self::prepare(path, clock).map_err(|error| Error(format!("{}: {error}", path.display())))
    }

    fn prepare(path: &Path, clock: Clock) -> rusqlite::Result<Self> {
        let connection = Connection::open(path)?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        // A crash of the program loses nothing. One of the machine may lose the last batches, and the rules repair that.
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        // There may be no folder for temporary files.
        connection.pragma_update(None, "temp_store", "MEMORY")?;
        connection.set_prepared_statement_cache_capacity(64);
        // D1's limits, so that no statement works only here.
        connection.set_limit(Limit::SQLITE_LIMIT_VARIABLE_NUMBER, 100)?;
        connection.set_limit(Limit::SQLITE_LIMIT_LENGTH, 2_000_000)?;
        connection.set_limit(Limit::SQLITE_LIMIT_SQL_LENGTH, 100_000)?;
        let now = Arc::new(AtomicI64::new(clock()));
        let told = Arc::clone(&now);
        // Within one statement it is always the same, as SQLite's own.
        let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
        connection.create_scalar_function("unixepoch", 0, flags, move |_| Ok(told.load(Relaxed)))?;
        Ok(Database { connection, clock, now })
    }

    /// Brings the tables up to date, each step whole or not at all.
    pub fn migrate(&mut self) -> Result<()> {
        let version = self
            .connection
            .pragma_query_value(None, "user_version", |row| row.get(0));
        let version: u32 = version.map_err(failed)?;
        let version = version as usize;
        if version > MIGRATIONS.len() {
            let error = "a newer stockhand has changed this database, start that one or a later one";
            return Err(Error(error.into()));
        }
        for (number, text) in (1..).zip(MIGRATIONS).skip(version) {
            let migrated = self.transaction(|connection, tick| {
                tick();
                connection.execute_batch(text)?;
                connection.pragma_update(None, "user_version", number)
            });
            migrated.map_err(|error| Error(format!("migration {number}: {error}")))?;
        }
        Ok(())
    }

    /// Runs all statements, or none if one fails.
    pub fn batch(&mut self, stmts: Vec<Stmt>) -> Result<Done> {
        self.transaction(|connection, tick| {
            let mut results = vec![];
            for Stmt { sql, values } in stmts {
                tick();
                let mut statement = connection.prepare_cached(sql)?;
                results.push(run(connection, &mut statement, values)?);
            }
            let pragma = |name| connection.pragma_query_value(None, name, |row| row.get::<_, i64>(0));
            let size = pragma("page_count")? * pragma("page_size")?;
            Ok(Done { results, size })
        })
        .map_err(failed)
    }

    /// `work` gets the connection, and what to call before each statement: it sets the statement's time.
    pub fn transaction<T>(
        &mut self,
        work: impl FnOnce(&Connection, &dyn Fn()) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let done = work(&transaction, &|| self.now.store((self.clock)(), Relaxed))?;
        transaction.commit()?;
        Ok(done)
    }
}

/// Runs a statement of this connection.
pub fn run(connection: &Connection, statement: &mut Statement<'_>, values: Vec<Value>) -> rusqlite::Result<Rows> {
    let names: Arc<[String]> = statement.column_names().map(String::from).collect();
    let values = values.into_iter().map(|value| match value {
        Value::Null => Sql::Null,
        Value::Int(number) => Sql::Integer(number),
        Value::Real(number) => Sql::Real(number),
        Value::Text(text) => Sql::Text(text),
        Value::Blob(bytes) => Sql::Blob(bytes),
    });
    let mut found = statement.query(params_from_iter(values))?;
    let mut rows = vec![];
    while let Some(row) = found.next()? {
        let value = |at| {
            Ok(match row.get_ref(at)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(number) => Value::Int(number),
                ValueRef::Real(number) => Value::Real(number),
                ValueRef::Text(text) => Value::Text(String::from_utf8_lossy(text).into_owned()),
                ValueRef::Blob(bytes) => Value::Blob(bytes.into()),
            })
        };
        rows.push(Row {
            names: Arc::clone(&names),
            values: (0..names.len()).map(value).collect::<rusqlite::Result<_>>()?,
        });
    }
    drop(found);
    // After a statement that only reads, the counter still shows the last one that wrote.
    let changes = if statement.readonly() {
        0
    } else {
        connection.changes() as i64
    };
    Ok(Rows {
        rows,
        changes,
        written: changes,
    })
}

/// A database for many requests at once, which take turns.
#[derive(Clone)]
pub struct Shared(Arc<Mutex<Database>>);

impl Shared {
    pub fn new(database: Database) -> Self {
        Shared(Arc::new(Mutex::new(database)))
    }

    /// Does `work` when it is this caller's turn, on a thread that may block.
    pub async fn with<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Database) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let turn = timeout(WAIT, Arc::clone(&self.0).lock_owned()).await;
        let mut database = turn.map_err(|_| Error(format!("the database was busy for {} s", WAIT.as_secs())))?;
        spawn_blocking(move || work(&mut database)).await.map_err(failed)?
    }
}

impl Db for Shared {
    async fn batch(&self, stmts: Vec<Stmt>) -> Result<Done> {
        self.with(|database| database.batch(stmts)).await
    }
}
