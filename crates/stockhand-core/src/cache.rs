use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::LazyLock;

use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};

use crate::result::{Digest as Named, Malformed, Read, difference, is_hash, read_result, read_tree};
use crate::sql::{D1_CAP, GRACE, PAGE, ROW, sql};
use crate::{Blobs, Db, Done, Error, Outside, Result, Row, Rows, Stmt, Stored, failed};

/// One project's stores and caps. Nothing below ever sees another project.
#[derive(Clone)]
pub struct Project<D, B> {
    pub name: String,
    pub db: D,
    pub bucket: B,
    pub max_bytes: i64,
    pub max_puts: i64,
    pub max_requests: i64,
    pub max_rows: i64,
    /// Farm members whose results count as absent.
    pub removed: Vec<String>,
}

/// One request's look at a project, by someone who may be there.
pub struct Visit<'a, D, B, O> {
    pub project: &'a Project<D, B>,
    /// Whose day this request counts in.
    pub who: String,
    /// The farm member who writes, or ''.
    pub writer: String,
    pub max_requests_day: Option<i64>,
    pub max_rows_day: Option<i64>,
    pub out: &'a O,
    /// The state as this request saw it last.
    pub(crate) seen: Option<State>,
    /// Its time is over, so nothing more is read for it.
    pub late: bool,
}

/// `outcome` goes to the log, and to the client when the status is not 200.
pub struct Answer<S> {
    pub status: u16,
    pub outcome: Cow<'static, str>,
    /// Something to look into, though the request was answered.
    pub error: Option<String>,
    /// Who wrote a result, and who confirmed it.
    pub writer: String,
    pub confirmed: String,
    /// The upload was the first to confirm another member's result.
    pub agreed: bool,
    pub body: Option<Body<S>>,
    pub bytes: Option<i64>,
    pub from: Option<&'static str>,
}

pub enum Body<S> {
    Bytes(Vec<u8>),
    /// So many bytes.
    Stream(i64, S),
}

impl<S> Answer<S> {
    pub fn new(status: u16, outcome: impl Into<Cow<'static, str>>) -> Self {
        Answer {
            status,
            outcome: outcome.into(),
            error: None,
            writer: String::new(),
            confirmed: String::new(),
            agreed: false,
            body: None,
            bytes: None,
            from: None,
        }
    }
    fn from(self, from: &'static str) -> Self {
        Answer {
            from: Some(from),
            ..self
        }
    }
    fn by(self, writer: &str, confirmed: &str) -> Self {
        let (writer, confirmed) = (writer.into(), confirmed.into());
        Answer {
            writer,
            confirmed,
            ..self
        }
    }
    pub fn with(self, body: Body<S>) -> Self {
        let bytes = match &body {
            Body::Bytes(bytes) => bytes.len() as i64,
            Body::Stream(size, _) => *size,
        };
        Answer {
            body: Some(body),
            bytes: Some(bytes),
            ..self
        }
    }
}

// The invariant: every file a stored result names has a row at least as recently used as the result, and every row's
// bytes are there. A batch is one transaction, and batches run one after another, so each must keep it alone.

const SMALL: i64 = 16 * 1024; // up to here a file lives in its row
const DIFFERS: &str = "!"; // stands in `confirmed` once a member sent another result
/// `from` of an answer that the cloud gave.
pub(crate) const CLOUD: &str = "cloud";
pub(crate) const SAMPLE: i64 = 1000; // what one counted request or row stands for
pub(crate) const MAX_FILES: usize = 10_000;
const MIB: i64 = 1024 * 1024;
pub(crate) const MAX_TREE: i64 = 16 * MIB;
pub(crate) const MAX_RESULT: i64 = MIB;
/// The largest number that JavaScript counts exactly: later than any day.
const NEVER: i64 = 9_007_199_254_740_991;

fn too_large<S>(what: String) -> Answer<S> {
    Answer::new(413, format!("{what}, tag the action no-remote-cache-upload"))
}
pub(crate) fn long_result<S>() -> Answer<S> {
    too_large(format!("a result may have at most {} MiB", MAX_RESULT / MIB))
}
fn many_files<S>() -> Answer<S> {
    too_large(format!("a result may name at most {MAX_FILES} files"))
}
fn large_tree<S>() -> Answer<S> {
    too_large(format!(
        "the listing of an output directory may have at most {} MiB",
        MAX_TREE / MIB
    ))
}

/// The empty file. Bazel never sends it and never asks for it.
const EMPTY: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// A day may use a tenth of the month.
pub(crate) fn per_day(month: i64) -> i64 {
    month / 10 + i64::from(month % 10 > 0)
}

/// What a statement that has STATE found in it.
#[derive(Clone, Copy)]
pub(crate) struct State {
    pub spent: i64,
    no_rows: i64,
    no_puts: i64,
    pub emptying: i64,
    emptied: i64,
    pub full: bool,
}

/// `tenths` of ten stretch the limits on requests.
pub(crate) fn limits<D, B, O>(p: &Visit<'_, D, B, O>, tenths: i64) -> String {
    let project = p.project;
    let (requests, rows, puts) = (project.max_requests, project.max_rows, project.max_puts);
    let stretched = |number: i64| number.saturating_mul(tenths) / 10;
    json!({
        "who": p.who, "writer": p.writer, "removed": project.removed,
        "requests": stretched(requests),
        "requests_day": stretched(per_day(requests)),
        "my_requests": stretched(p.max_requests_day.unwrap_or(per_day(requests))),
        "rows": rows, "rows_day": per_day(rows), "my_rows": p.max_rows_day.unwrap_or(per_day(rows)),
        "puts": puts, "puts_day": per_day(puts),
    })
    .to_string()
}

pub(crate) fn not_stored<S>() -> Answer<S> {
    Answer::new(404, "not stored")
}
/// For a site that cannot store what the cloud may have.
pub(crate) fn closed<S>() -> Answer<S> {
    Answer::new(404, "not stored, and there is no room to get it from the cloud")
}
// The reasons for a 507. Each says when it ends.
const LATER: &str = "builds go on without the cache until";
/// In the order of `spent`, less one.
static SPENT: LazyLock<[String; 3]> = LazyLock::new(|| {
    [
        format!("the project's requests for this month are used up, {LATER} next month or a higher max_requests"),
        format!("the project's requests for today are used up, {LATER} tomorrow (UTC) or a higher max_requests"),
        format!("your requests for today are used up, {LATER} tomorrow (UTC) or a higher max_requests_day"),
    ]
});
/// In the order of `no_rows`, less one.
static NO_ROWS: [&str; 3] = [
    "the project's database writes for this month are used up, until next month or a higher max_rows",
    "the project's database writes for today are used up, until tomorrow (UTC) or a higher max_rows",
    "your database writes for today are used up, until tomorrow (UTC) or a higher max_rows_day",
];
/// In the order of `no_puts`, less one.
static NO_PUTS: [&str; 2] = [
    "the project's large uploads for this month are used up, until next month or a higher max_puts",
    "the project's large uploads for today are used up, until tomorrow (UTC) or a higher max_puts",
];
const EMPTIED: &str = "the cache is being emptied, it takes files again when an hourly run has finished that";
const NO_SPACE: &str = "the disk is full, lower max_bytes or make room";

/// The text with this number, counted from 1.
fn numbered<T: ToString>(texts: &[T], number: i64) -> String {
    let at = usize::try_from(number - 1).unwrap_or(usize::MAX);
    texts.get(at).map(ToString::to_string).unwrap_or_default()
}
fn spent<S>(number: i64) -> Answer<S> {
    Answer::new(507, numbered(&*SPENT, number))
}
fn no_rows<S>(number: i64) -> Answer<S> {
    Answer::new(507, numbered(&NO_ROWS, number))
}
fn stale<S>(number: i64) -> Answer<S> {
    let reason = numbered(&NO_ROWS, number);
    let outcome = "the result is stored, but the cache cannot write down that its files are in use";
    Answer::new(507, format!("{outcome}: {reason}"))
}
fn full<S>() -> Answer<S> {
    let outcome = "the cache is full, it takes files again when an hourly run finds enough unused";
    Answer::new(507, format!("{outcome} for {GRACE} days"))
}
fn no_room<S>() -> Answer<S> {
    let outcome = "the file does not fit under max_bytes, raise it or wait";
    let when = format!("near that limit an hourly run drops what is unused for {GRACE} days");
    Answer::new(507, format!("{outcome}: {when}"))
}

/// Whether it says that requests are used up.
pub(crate) fn is_spent<S>(answer: &Answer<S>) -> bool {
    SPENT.iter().any(|outcome| *outcome == answer.outcome)
}

/// Whether an hourly run might make the room that it asks for.
pub(crate) fn wants_room<S>(answer: &Answer<S>) -> bool {
    let mut all = [full::<S>(), no_room(), closed()].into_iter();
    // The cloud's store may be full too, and says so in the same words.
    answer.from != Some(CLOUD) && all.any(|one| one.outcome == answer.outcome)
}

/// Why a batch stored nothing, from the state it read itself: a later look may find another.
fn refusal<S>(state: &State, otherwise: Answer<S>) -> Answer<S> {
    if state.spent != 0 {
        spent(state.spent)
    } else if state.emptying != 0 {
        Answer::new(507, EMPTIED)
    } else if state.full {
        full()
    } else if state.no_rows != 0 {
        no_rows(state.no_rows)
    } else {
        otherwise
    }
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}
pub fn sha256(bytes: &[u8]) -> String {
    digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Runs statements in one transaction.
pub(crate) async fn batch<const N: usize>(db: &impl Db, stmts: [Stmt; N]) -> Result<[Rows; N]> {
    each(db.batch(stmts.into()).await?)
}
/// What each of N statements did.
pub(crate) fn each<const N: usize>(done: Done) -> Result<[Rows; N]> {
    let missing = |rows: Vec<Rows>| Error(format!("the database answered {} statements of {N}", rows.len()));
    done.results.try_into().map_err(missing)
}
pub(crate) async fn run(db: &impl Db, stmt: Stmt) -> Result<Rows> {
    let [rows] = batch(db, [stmt]).await?;
    Ok(rows)
}

/// The one row of `state`.
pub(crate) fn only(rows: Rows) -> Result<Row> {
    let missing = || Error("the state table has no row, run INSERT INTO state DEFAULT VALUES".into());
    rows.rows.into_iter().next().ok_or_else(missing)
}

pub(crate) fn look<D, B, O>(p: &mut Visit<'_, D, B, O>, rows: Rows) -> Result<(State, Row)> {
    let row = only(rows)?;
    let state = State {
        spent: row.int("spent"),
        no_rows: row.int("no_rows"),
        no_puts: row.int("no_puts"),
        emptying: row.int("emptying"),
        emptied: row.int("emptied"),
        full: row.is("full"),
    };
    p.seen = Some(state);
    Ok((state, row))
}

/// Changes when results that were served may have gone: with `removed`, and at both ends of an emptying.
pub async fn epoch<D: Db, B, O>(p: &Visit<'_, D, B, O>) -> Result<String> {
    let (emptying, emptied) = match p.seen {
        Some(state) => (state.emptying, state.emptied),
        None => {
            let row = only(run(&p.project.db, Stmt::new(sql!("SELECT emptying, emptied FROM state"))).await?)?;
            (row.int("emptying"), row.int("emptied"))
        }
    };
    let mut removed = p.project.removed.clone();
    removed.sort();
    let text = json!([removed, emptying, emptied]).to_string();
    Ok(sha256(text.as_bytes()).chars().take(16).collect())
}

#[derive(Default)]
pub struct Counts {
    pub requests: i64,
    pub rows: i64,
    pub gets: i64,
    pub hits: i64,
    pub refused: i64,
    pub agreed: i64,
}

/// Adds to the month and to the day. A request is served though it cannot be counted.
pub async fn count<D: Db, B, O: Outside>(p: &Visit<'_, D, B, O>, add: Counts) {
    let everyone = json!(["*", p.who]).to_string();
    let counted = batch(
        &p.project.db,
        [
            Stmt::new(sql!("UPDATE state SET requests = requests + ?1, rows = rows + ?2, gets = gets + ?3,
					hits = hits + ?4, refused = refused + ?5, agreed = agreed + ?6"))
            .bind(add.requests)
            .bind(add.rows)
            .bind(add.gets)
            .bind(add.hits)
            .bind(add.refused)
            .bind(add.agreed),
            Stmt::new(sql!("INSERT INTO usage (who, day, requests, rows) SELECT value, ${TODAY}, ?2, ?3 FROM json_each(?1)
					WHERE true ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, rows = rows + excluded.rows"))
            .bind(everyone)
            .bind(add.requests)
            .bind(add.rows),
        ],
    );
    if let Err(error) = counted.await {
        let line = json!({ "project": p.project.name, "kind": "count", "error": error.0 });
        p.out.log(true, &line.to_string());
    }
}

/// Counts the rows that a client's batch wrote. About one batch in 1,000 rows is counted, as 1,000, so that counting
/// costs little; a batch of more is always counted, as it is.
pub(crate) async fn count_rows<D: Db, B, O: Outside>(p: &Visit<'_, D, B, O>, batch: &[Rows]) {
    let rows = batch.iter().map(|one| one.written).sum::<i64>();
    if p.out.chance() * (SAMPLE as f64) < rows as f64 {
        let rows = rows.max(SAMPLE);
        count(
            p,
            Counts {
                rows,
                ..Counts::default()
            },
        )
        .await;
    }
}

pub(crate) async fn put_file<D: Db, B: Blobs, O: Outside>(
    p: &mut Visit<'_, D, B, O>,
    hash: &str,
    size: i64,
    body: &mut B::Body,
) -> Result<Answer<B::Body>> {
    let Project { db, bucket, .. } = p.project;
    let mismatch = || Answer::new(400, "the bytes do not have the SHA-256 in the path");
    let small = if size <= SMALL {
        Some(bucket.read(body).await?)
    } else {
        None
    };
    if small.as_ref().is_some_and(|small| sha256(small) != hash) {
        return Ok(mismatch());
    }

    let add = match &small {
        Some(small) => Stmt::new(sql!(
            "INSERT INTO files (hash, data, size, db, used, writer)
						SELECT ?2, ?3, 0, ?4, ${TODAY}, ?1 ->> 'writer' FROM ${STATE}
						WHERE NOT emptying AND NOT full AND NOT spent AND NOT no_rows ON CONFLICT DO NOTHING"
        ))
        .bind(limits(p, 10))
        .bind(hash)
        .bind(small.as_slice())
        .bind(small.len() as i64 + ROW),
        None => Stmt::new(sql!(
            "UPDATE state SET puts = puts + 1, bytes = bytes + ?3, objects = objects + 1,
						puts_today = iif(day = ${TODAY}, puts_today, 0) + 1, day = ${TODAY}
						WHERE EXISTS (SELECT 1 FROM ${STATE} WHERE NOT emptying AND NOT full AND NOT spent
							AND NOT no_rows AND NOT no_puts AND bytes + ?3 <= ?4)
						AND NOT EXISTS (SELECT 1 FROM files WHERE hash = ?2)"
        ))
        .bind(limits(p, 10))
        .bind(hash)
        .bind(size)
        .bind(p.project.max_bytes),
    };
    let done = batch(
        db,
        [
            Stmt::new(sql!(
                "SELECT 1 FROM files WHERE hash = ?1 AND used > ${TODAY} - ${TOUCH}"
            ))
            .bind(hash),
            Stmt::new(sql!(
                "UPDATE files SET used = ${TODAY} WHERE hash = ?2 AND used <= ${TODAY} - ${TOUCH}
				AND EXISTS (SELECT 1 FROM ${STATE} WHERE NOT emptying AND NOT spent AND NOT no_rows)"
            ))
            .bind(limits(p, 10))
            .bind(hash),
            add,
            Stmt::new(sql!(
                "SELECT *, NOT emptying AND EXISTS (SELECT 1 FROM files WHERE hash = ?2) AS known FROM ${STATE}"
            ))
            .bind(limits(p, 10))
            .bind(hash),
        ],
    )
    .await?;
    count_rows(p, &done).await;
    let [fresh, touched, added, after] = done;
    let (state, row) = look(p, after)?;
    if state.spent != 0 {
        return Ok(spent(state.spent));
    }
    if row.is("known") {
        if small.is_some() && added.changes != 0 {
            return Ok(Answer::new(200, "stored").from("d1"));
        }
        if !fresh.rows.is_empty() || touched.changes != 0 {
            return Ok(Answer::new(200, "known").from("d1"));
        }
        // It may be evicted within the hour, so the client must not count on it.
        return Ok(no_rows(if state.no_rows == 0 { 2 } else { state.no_rows }));
    }
    if small.is_some() || added.changes == 0 {
        let otherwise = match state.no_puts {
            0 => no_room(),
            number => Answer::new(507, numbered(&NO_PUTS, number)),
        };
        return Ok(refusal(&state, otherwise));
    }

    // A fresh key for every upload, so that no delete, however late, can hit a file sent again.
    let key = format!("{hash}/{}", p.out.upload_id());
    match bucket.put(&key, body, unhex(hash)?).await? {
        Stored::Yes => {}
        Stored::WrongHash => return Ok(mismatch()),
        Stored::NoSpace => return Ok(Answer::new(507, NO_SPACE)),
    }
    // If this batch throws, its row may exist all the same: leave the object to the sweep.
    let end = batch(
        db,
        [
            Stmt::new(sql!(
                "INSERT INTO files (hash, key, size, db, used, writer)
				SELECT ?2, ?3, ?4, ${ROW}, ${TODAY}, ?1 ->> 'writer' FROM ${STATE}
				WHERE NOT emptying AND NOT no_rows ON CONFLICT DO NOTHING"
            ))
            .bind(limits(p, 10))
            .bind(hash)
            .bind(key.as_str())
            .bind(size),
            Stmt::new(sql!("SELECT key FROM files WHERE hash = ?1")).bind(hash),
            Stmt::new(sql!("SELECT * FROM ${STATE}")).bind(limits(p, 10)),
        ],
    )
    .await?;
    count_rows(p, &end).await;
    let [_, kept, after] = end;
    let kept = kept.rows.first();
    if kept.and_then(|row| row.text("key")) != Some(&key) {
        bucket.delete(&[key]).await?;
    }
    let (state, _) = look(p, after)?;
    Ok(if kept.is_some() {
        Answer::new(200, "stored").from("r2")
    } else if state.no_rows != 0 {
        no_rows(state.no_rows)
    } else {
        Answer::new(507, EMPTIED)
    })
}

fn unhex(hash: &str) -> Result<[u8; 32]> {
    let pair = |at: usize| u8::from_str_radix(hash.get(at..at + 2)?, 16).ok();
    let bytes: Option<Vec<u8>> = (0..64).step_by(2).map(pair).collect();
    let bytes = bytes.and_then(|bytes| bytes.try_into().ok());
    bytes.ok_or_else(|| Error(format!("{hash} is no SHA-256")))
}

/// Beyond the limits on requests by a tenth, so that a build can still fetch the files of a result it was given.
pub(crate) async fn get_file<D: Db, B: Blobs, O: Outside>(
    p: &mut Visit<'_, D, B, O>,
    hash: &str,
) -> Result<Answer<B::Body>> {
    let Project { db, bucket, .. } = p.project;
    loop {
        let read = Stmt::new(sql!(
            "SELECT now.*, key, data FROM ${STATE} AS now LEFT JOIN files ON hash = ?2 AND NOT emptying"
        ))
        .bind(limits(p, 11))
        .bind(hash);
        let (state, row) = look(p, run(db, read).await?)?;
        if state.spent != 0 {
            return Ok(spent(state.spent));
        }
        if let Some(data) = row.bytes("data") {
            return Ok(Answer::new(200, "hit").with(Body::Bytes(data.into())).from("d1"));
        }
        let Some(key) = row.text("key") else {
            return Ok(not_stored());
        };
        if let Some((size, body)) = bucket.get(key).await? {
            return Ok(Answer::new(200, "hit").with(Body::Stream(size, body)).from("r2"));
        }

        // Evicted since the row was read, and perhaps sent again under another key: then
        // nothing matches here, and the next round finds the new row or none.
        let done = batch(
            db,
            [
                Stmt::new(sql!(
                    "DELETE FROM results WHERE EXISTS (SELECT 1 FROM files WHERE hash = ?2 AND key = ?3)
					AND EXISTS (SELECT 1 FROM json_each(results.files) WHERE value = ?2) AND ${MAY_WRITE}"
                ))
                .bind(limits(p, 11))
                .bind(hash)
                .bind(key),
                // The limit may be reached for one statement and not for the other: midnight.
                Stmt::new(sql!(
                    "DELETE FROM files WHERE hash = ?2 AND key = ?3 AND ${MAY_WRITE}
					AND NOT EXISTS (SELECT 1 FROM results, json_each(results.files) WHERE value = ?2)"
                ))
                .bind(limits(p, 11))
                .bind(hash)
                .bind(key),
                Stmt::new(sql!("SELECT 1 FROM files WHERE hash = ?1 AND key = ?2"))
                    .bind(hash)
                    .bind(key),
            ],
        )
        .await?;
        count_rows(p, &done).await;
        let [_, deleted, left] = done;
        if deleted.changes != 0 {
            let line = json!({ "error": "an object with a row was not in the bucket", "key": key });
            p.out.log(true, &line.to_string());
        }
        if !left.rows.is_empty() {
            return Ok(not_stored());
        }
    }
}

fn touch_result() -> &'static str {
    sql!("UPDATE results SET used = ${TODAY} WHERE hash = ?2 AND used < ${TODAY} AND ${MAY_WRITE}")
}
/// Gives a result's files the result's own day, not the clock's: it may have moved on, or back.
/// Needs no limit of its own: if the statement before it wrote nothing, no file is behind its result.
fn touch_files() -> &'static str {
    sql!(
        "UPDATE files SET used = (SELECT used FROM results WHERE hash = ?1)
	WHERE hash IN (SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)
	AND used < (SELECT used FROM results WHERE hash = ?1)"
    )
}

struct Kept {
    state: State,
    body: Option<Vec<u8>>,
    writer: String,
    confirmed: String,
    stale: bool,
}

/// The state and the stored result, touched together with its files if today's first use may be written down.
async fn use_result<D: Db, B, O: Outside>(p: &mut Visit<'_, D, B, O>, hash: &str) -> Result<Kept> {
    let db = &p.project.db;
    let read = Stmt::new(sql!("SELECT now.*, body, writer, ${CONFIRMED} AS confirmed, used <= ${TODAY} - ${TOUCH} AS stale FROM ${STATE} AS now
			LEFT JOIN results ON hash = ?2 AND NOT emptying AND writer NOT IN ${REMOVED}"))
    .bind(limits(p, 10))
    .bind(hash);
    let (mut state, mut row) = look(p, run(db, read.clone()).await?)?;
    // The answer promises the files for a day, so it waits for a batch that midnight did not
    // split. A clock that jumps about could split every one, so the tries are counted.
    let mut tries = 0;
    while row.is("stale") && state.spent == 0 && state.no_rows == 0 && tries < 3 {
        let done = batch(
            db,
            [
                Stmt::new(touch_result()).bind(limits(p, 10)).bind(hash),
                Stmt::new(touch_files()).bind(hash),
                read.clone(),
            ],
        )
        .await?;
        count_rows(p, &done).await;
        let [_, _, after] = done;
        (state, row) = look(p, after)?;
        tries += 1;
    }
    Ok(Kept {
        state,
        body: row.bytes("body").map(<[u8]>::to_vec),
        writer: row.text("writer").unwrap_or_default().into(),
        confirmed: row.text("confirmed").unwrap_or_default().into(),
        stale: row.is("stale"),
    })
}

/// What ends the storing of a result early.
pub(crate) enum Fault {
    Malformed(Malformed),
    Failed(Error),
}
impl From<Malformed> for Fault {
    fn from(malformed: Malformed) -> Self {
        Fault::Malformed(malformed)
    }
}
impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        Fault::Failed(error)
    }
}

/// The first result for a key stays. A later one is compared with it, if another farm member wrote it.
pub(crate) async fn put_result<D: Db, B: Blobs, O: Outside>(
    p: &mut Visit<'_, D, B, O>,
    hash: &str,
    body: &[u8],
) -> Result<Answer<B::Body>> {
    loop {
        match store_result(p, hash, body).await {
            Ok(Some(answer)) => return Ok(answer),
            // Someone else was first by a moment.
            Ok(None) => {}
            Err(Fault::Malformed(Malformed(why))) => {
                return Ok(Answer::new(400, format!("not an ActionResult: {why}")));
            }
            Err(Fault::Failed(error)) => return Err(error),
        }
    }
}

/// None if another result came between the look and the insert.
async fn store_result<D: Db, B: Blobs, O: Outside>(
    p: &mut Visit<'_, D, B, O>,
    hash: &str,
    body: &[u8],
) -> std::result::Result<Option<Answer<B::Body>>, Fault> {
    let db = &p.project.db;
    let result = read_result(body)?;
    let mut named = Names::default();
    named.extend(result.files.iter().chain(&result.trees));
    if named.list.len() > MAX_FILES {
        return Ok(Some(many_files()));
    }

    let stored = use_result(p, hash).await?;
    if stored.state.spent != 0 {
        return Ok(Some(spent(stored.state.spent)));
    }
    if stored.stale {
        let number = stored.state.no_rows;
        return Ok(Some(stale(if number == 0 { 2 } else { number })));
    }
    if let Some(first) = &stored.body {
        return Ok(Some(compare(p, hash, &stored, first, &result).await?));
    }

    if let Some(refused) = open_trees(p, &result.trees, &mut named).await? {
        return Ok(Some(refused));
    }

    let hashes: Vec<String> = named.list.into_iter().map(|file| file.hash).collect();
    let files = Json::from(hashes).to_string();
    let shape = sha256(Json::from(result.paths).to_string().as_bytes());
    let done = batch(
        db,
        [
            Stmt::new(sql!(
                "INSERT INTO results (hash, body, files, db, used, writer, shape)
				SELECT ?2, ?3, ?4, ?5, ${TODAY}, ?1 ->> 'writer', ?6 FROM ${STATE}
				WHERE NOT emptying AND NOT full AND NOT spent AND NOT no_rows
				AND (SELECT count(*) FROM files WHERE hash IN (SELECT value FROM json_each(?4))) = json_array_length(?4)
				ON CONFLICT (hash) DO UPDATE SET body = excluded.body, files = excluded.files, db = excluded.db,
				used = max(used, excluded.used), writer = excluded.writer, confirmed = '', shape = excluded.shape
				WHERE results.writer IN ${REMOVED}"
            ))
            .bind(limits(p, 10))
            .bind(hash)
            .bind(body)
            .bind(files.as_str())
            .bind((body.len() + files.len()) as i64 + ROW)
            .bind(shape),
            Stmt::new(touch_files()).bind(hash),
            Stmt::new(sql!(
                "SELECT *, EXISTS (SELECT 1 FROM results WHERE hash = ?2 AND writer NOT IN ${REMOVED}) AS known
				FROM ${STATE}"
            ))
            .bind(limits(p, 10))
            .bind(hash),
        ],
    )
    .await?;
    count_rows(p, &done).await;
    let [inserted, _, after] = done;
    let (state, row) = look(p, after)?;
    if inserted.changes != 0 {
        return Ok(Some(Answer::new(200, "stored").from("d1").by(&p.writer, "")));
    }
    if row.is("known") && state.emptying == 0 {
        return Ok(None);
    }
    Ok(Some(refusal(&state, missing())))
}

fn missing<S>() -> Answer<S> {
    Answer::new(409, "a file this result names is not stored, upload the files first")
}

/// Adds the files that these stored trees name. If a result with them cannot be stored, it says why.
pub(crate) async fn open_trees<D: Db, B: Blobs, O: Outside>(
    p: &mut Visit<'_, D, B, O>,
    trees: &[Named],
    named: &mut Names,
) -> std::result::Result<Option<Answer<B::Body>>, Fault> {
    let bucket = &p.project.bucket;
    let mut each = Names::default();
    each.extend(trees);
    for tree in &each.list {
        let file = get_file(p, &tree.hash).await?;
        if file.status == 507 {
            return Ok(Some(file));
        }
        let Some(body) = file.body else {
            return Ok(Some(missing()));
        };
        if file.bytes.unwrap_or_default() > MAX_TREE {
            return Ok(Some(large_tree()));
        }
        let bytes = match body {
            Body::Bytes(bytes) => bytes,
            Body::Stream(_, mut stream) => bucket.read(&mut stream).await?,
        };
        named.extend(&read_tree(&bytes)?);
        if named.list.len() > MAX_FILES {
            return Ok(Some(many_files()));
        }
    }
    Ok(None)
}

/// Files in the order they came, each once, without the empty one.
#[derive(Default)]
pub(crate) struct Names {
    pub list: Vec<Named>,
    seen: HashSet<String>,
}
impl Names {
    pub fn extend<'a>(&mut self, files: impl IntoIterator<Item = &'a Named>) {
        for file in files {
            if file.hash != EMPTY && self.seen.insert(file.hash.clone()) {
                self.list.push(file.clone());
            }
        }
    }
}

/// Notes whether `later` agrees with a result that another member stored and nobody has confirmed.
async fn compare<D: Db, B, O: Outside, S>(
    p: &Visit<'_, D, B, O>,
    hash: &str,
    stored: &Kept,
    body: &[u8],
    later: &Read,
) -> std::result::Result<Answer<S>, Fault> {
    let Kept { writer, confirmed, .. } = stored;
    let known = Answer::new(200, "known").from("d1").by(writer, confirmed);
    if p.writer.is_empty()
        || writer.is_empty()
        || p.writer == *writer
        || (!confirmed.is_empty() && confirmed != DIFFERS)
    {
        return Ok(known);
    }
    let differs = difference(&read_result(body)?, later);
    if differs.is_none() && !confirmed.is_empty() {
        return Ok(known);
    }
    let verdict = if differs.is_some() { DIFFERS } else { &p.writer };
    // It names the body that was compared: the row may have gone since, and another come.
    let done = batch(
        &p.project.db,
        [
            Stmt::new(sql!(
                "UPDATE results SET confirmed = ?4 WHERE hash = ?2 AND body = ?3 AND ${CONFIRMED} = '' AND ${MAY_WRITE}"
            ))
            .bind(limits(p, 10))
            .bind(hash)
            .bind(body)
            .bind(verdict),
            Stmt::new(sql!(
                "INSERT INTO disagreements (hash, writer, first_writer, shape, differs, day)
				SELECT hash, ?1 ->> 'writer', writer, shape, ?4, ${TODAY} FROM results
				WHERE hash = ?2 AND body = ?3 AND ?4 IS NOT NULL AND ${MAY_WRITE} ON CONFLICT DO NOTHING"
            ))
            .bind(limits(p, 10))
            .bind(hash)
            .bind(body)
            .bind(differs.as_deref()),
        ],
    )
    .await?;
    count_rows(p, &done).await;
    let [confirming, _] = done;
    if differs.is_some() {
        let error = format!(
            "{} sent another result than {writer} stored, the table disagreements says what differs",
            p.writer
        );
        return Ok(Answer {
            confirmed: DIFFERS.into(),
            error: Some(error),
            ..known
        });
    }
    if confirming.changes == 0 {
        return Ok(known);
    }
    Ok(Answer {
        confirmed: verdict.into(),
        agreed: true,
        ..known
    })
}

pub(crate) async fn get_result<D: Db, B: Blobs, O: Outside>(
    p: &mut Visit<'_, D, B, O>,
    hash: &str,
) -> Result<Answer<B::Body>> {
    let kept = use_result(p, hash).await?;
    let State { spent, no_rows, .. } = kept.state;
    if spent != 0 {
        return Ok(self::spent(spent));
    }
    if kept.stale && no_rows != 0 {
        return Ok(stale(no_rows));
    }
    Ok(match kept.body {
        Some(body) if !kept.stale => Answer::new(200, "hit")
            .from("d1")
            .by(&kept.writer, &kept.confirmed)
            .with(Body::Bytes(body)),
        _ => not_stored(),
    })
}

type Line = serde_json::Map<String, Json>;

/// The hourly run: finish an emptying, count, evict, sweep. It may die anywhere, or meet another run.
/// Returns the state after it, each figure with its cap; `d1_bytes` only if the run counted.
pub(crate) async fn maintain<D: Db, B: Blobs>(p: &Project<D, B>) -> Result<Line> {
    let db = &p.db;
    let [_, begun] = batch(
        db,
        [
            Stmt::new(sql!(
                "UPDATE state SET puts = 0, requests = 0, rows = 0, gets = 0, hits = 0, refused = 0,
			agreed = 0, month = ${MONTH} WHERE month <> ${MONTH}"
            )),
            Stmt::new(sql!(
                "SELECT unixepoch() AS now, ${TODAY} AS today, emptying FROM state"
            )),
        ],
    )
    .await?;
    let begun = only(begun)?;
    let mut deleted = 0;
    if begun.is("emptying") {
        deleted += remove(p, NEVER, 1).await?;
        // swept = 0 asks for a count and a sweep below.
        run(
            db,
            Stmt::new(sql!(
                "UPDATE state SET emptying = 0, swept = 0, emptied = emptied + 1 WHERE emptying
				AND NOT EXISTS (SELECT 1 FROM results) AND NOT EXISTS (SELECT 1 FROM files)"
            )),
        )
        .await?;
    }

    deleted += remove_writers(p).await?;

    let due = Stmt::new(sql!(
        "SELECT swept < ?1 AS sweep FROM state WHERE swept < ?1 OR full OR bytes >= ?2 * 0.9"
    ))
    .bind(begun.int("today"))
    .bind(p.max_bytes);
    let due = run(db, due).await?.rows.into_iter().next();
    let sweeps = due.as_ref().is_some_and(|row| row.is("sweep"));
    let mut counted = match due {
        Some(_) => Some(measure(p).await?),
        None => None,
    };
    let cut = counted.as_ref().and_then(|counted| counted.cut);
    if let Some(cut) = cut {
        deleted += remove(p, cut, 0).await?;
        counted = Some(measure(p).await?);
    }
    let strays = if sweeps { sweep(p, begun.int("now")).await? } else { 0 };
    if sweeps {
        batch(
            db,
            [
                Stmt::new(sql!("DELETE FROM usage WHERE ${old}")),
                Stmt::new(sql!("DELETE FROM disagreements WHERE ${old}")),
            ],
        )
        .await?;
    }
    let state = Stmt::new(sql!(
        "UPDATE state SET last_run = unixepoch(), swept = max(swept, ?1)
			RETURNING full, emptying, bytes AS r2_bytes, ?2 AS max_bytes, puts, ?3 AS max_puts,
			requests, ?4 AS max_requests, rows, ?5 AS max_rows"
    ))
    .bind(if sweeps { begun.int("today") } else { 0 })
    .bind(p.max_bytes)
    .bind(p.max_puts)
    .bind(p.max_requests)
    .bind(p.max_rows);
    let mut line = Line::new();
    if let Some(row) = run(db, state).await?.rows.into_iter().next()
        && let Json::Object(state) = Json::from(row)
    {
        line = state;
    }
    if let Some(counted) = counted {
        line.insert("d1_bytes".into(), counted.db.into());
    }
    line.insert("max_d1_bytes".into(), D1_CAP.into());
    line.insert("cut".into(), cut.into());
    line.insert("deleted".into(), deleted.into());
    line.insert("strays".into(), strays.into());
    Ok(line)
}

struct Measured {
    /// What the rows cost the database.
    db: i64,
    /// The day up to which they must go.
    cut: Option<i64>,
}

/// Corrects `bytes`, `objects` and `full`.
async fn measure<D: Db, B>(p: &Project<D, B>) -> Result<Measured> {
    let [_, days] = batch(
        &p.db,
        [
            Stmt::new(sql!(
                "UPDATE state SET (bytes, objects, full) = (SELECT ifnull(sum(size), 0), ifnull(sum(size > 0), 0),
				ifnull(sum(size), 0) > ?1 OR ifnull(sum(db), 0) > ${D1_CAP} FROM ${rows})"
            ))
            .bind(p.max_bytes),
            Stmt::new(sql!(
                "SELECT used, sum(size) AS size, sum(db) AS db, used <= ${TODAY} - ${GRACE} AS old
			FROM ${rows} GROUP BY used ORDER BY used"
            )),
        ],
    )
    .await?;
    let sum = |column: &str| days.rows.iter().map(|day| day.int(column)).sum::<i64>();
    let below = |number: i64, part: f64, cap: i64| number as f64 <= cap as f64 * part;
    let (mut size, total) = (sum("size"), sum("db"));
    let mut cut = None;
    if below(size, 0.9, p.max_bytes) && below(total, 0.9, D1_CAP) {
        return Ok(Measured { db: total, cut });
    }
    let mut db = total;
    for day in &days.rows {
        if !day.is("old") || (below(size, 0.8, p.max_bytes) && below(db, 0.8, D1_CAP)) {
            break;
        }
        size -= day.int("size");
        db -= day.int("db");
        cut = Some(day.int("used"));
    }
    Ok(Measured { db: total, cut })
}

/// Deletes the results of members in `removed`. Their files go when they are unused.
async fn remove_writers<D: Db, B>(p: &Project<D, B>) -> Result<i64> {
    let mut deleted = 0;
    let mut page = if p.removed.is_empty() { 0 } else { PAGE };
    while page == PAGE {
        let delete = Stmt::new(sql!(
            "DELETE FROM results WHERE hash IN (SELECT hash FROM results WHERE writer IN ${REMOVED} LIMIT ${PAGE})"
        ))
        .bind(json!({ "removed": p.removed }).to_string());
        page = run(&p.db, delete).await?.changes;
        deleted += page;
    }
    Ok(deleted)
}

/// Deletes every row last used on day `cut` or before: results first, then files, and objects after their rows. Each
/// statement names its reason, so a run that is overtaken by the start or the end of an emptying stops.
async fn remove<D: Db, B: Blobs>(p: &Project<D, B>, cut: i64, emptying: i64) -> Result<i64> {
    let mut deleted = 0;
    loop {
        let delete = Stmt::new(sql!(
            "DELETE FROM results WHERE hash IN (SELECT hash FROM results WHERE used <= ?1 LIMIT ${PAGE})
				AND ${EMPTYING} = ?2"
        ))
        .bind(cut)
        .bind(emptying);
        let changes = run(&p.db, delete).await?.changes;
        deleted += changes;
        if changes < PAGE {
            break;
        }
    }
    loop {
        let delete = Stmt::new(sql!(
            "DELETE FROM files WHERE hash IN (SELECT hash FROM files WHERE used <= ?1 LIMIT ${PAGE})
				AND ${EMPTYING} = ?2 AND NOT EXISTS (SELECT 1 FROM results WHERE used <= ?1) RETURNING key"
        ))
        .bind(cut)
        .bind(emptying);
        let rows = run(&p.db, delete).await?.rows;
        let keys = texts(&rows, "key");
        if !keys.is_empty() {
            p.bucket.delete(&keys).await?;
        }
        deleted += rows.len() as i64;
        if (rows.len() as i64) < PAGE {
            break;
        }
    }
    Ok(deleted)
}

/// A column's texts, without the rows that have none.
fn texts(rows: &[Row], column: &str) -> Vec<String> {
    rows.iter()
        .filter_map(|row| row.text(column))
        .map(String::from)
        .collect()
}

/// Whether put_file can have named an object so: a hash, a slash and a UUID.
fn is_our_key(key: &str) -> bool {
    let Some((hash, id)) = key.split_once('/') else {
        return false;
    };
    let is_hex = |part: &str| part.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    let groups: Vec<_> = id.split('-').collect();
    is_hash(hash)
        && groups.iter().map(|group| group.len()).eq([8, 4, 4, 4, 12])
        && groups.iter().all(|group| is_hex(group))
}

/// Deletes objects that no row names. One younger than a day may still be waiting for its row, and one whose key
/// put_file cannot have made is someone else's.
async fn sweep<D: Db, B: Blobs>(p: &Project<D, B>, now: i64) -> Result<i64> {
    let mut strays = 0;
    let mut cursor: Option<String> = None;
    loop {
        let page = p.bucket.list(cursor.as_deref()).await?;
        let ours = page.objects.into_iter().filter(|object| is_our_key(&object.key));
        let old = ours.filter(|object| object.uploaded < now - 86400);
        let keys: Vec<String> = old.map(|object| object.key).collect();
        let find = Stmt::new(sql!(
            "SELECT j.value AS key FROM json_each(?1) AS j WHERE NOT EXISTS
				(SELECT 1 FROM files WHERE files.hash = substr(j.value, 1, 64) AND files.key = j.value)"
        ))
        .bind(serde_json::to_string(&keys).map_err(failed)?);
        let lost = texts(&run(&p.db, find).await?.rows, "key");
        if !lost.is_empty() {
            p.bucket.delete(&lost).await?;
        }
        strays += lost.len() as i64;
        cursor = page.next;
        if cursor.is_none() {
            return Ok(strays);
        }
    }
}

pub(crate) struct Condition {
    /// Seconds since the last finished run.
    pub age: i64,
    /// Whether the month's requests or rows are used up.
    pub spent: bool,
}

pub(crate) async fn condition<D: Db, B>(p: &Project<D, B>) -> Result<Condition> {
    let look = Stmt::new(sql!(
        "SELECT unixepoch() - last_run AS age, requests >= ?1 OR rows >= ?2 AS spent FROM state"
    ))
    .bind(p.max_requests)
    .bind(p.max_rows);
    let row = only(run(&p.db, look).await?)?;
    Ok(Condition {
        age: row.int("age"),
        spent: row.is("spent"),
    })
}
