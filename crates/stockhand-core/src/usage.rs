use serde_json::{Map, Value as Json, json};

use crate::cache::{Answer, Body, Project, Visit, condition, each, only, per_day};
use crate::sql::{D1_CAP, sql};
use crate::{Db, Result, Row, Stmt, Value};

/// US dollars at Cloudflare's list prices, read on 2026-12-24:
/// https://developers.cloudflare.com/workers/platform/pricing/
/// https://developers.cloudflare.com/d1/platform/pricing/
/// https://developers.cloudflare.com/r2/pricing/ (storage: the price from 2027 on)
mod prices {
    pub const READ: &str = "2026-12-24";
    pub const MILLION_REQUESTS: f64 = 0.3;
    pub const MILLION_ROWS: f64 = 1.0;
    pub const MILLION_PUTS: f64 = 4.5;
    pub const MILLION_R2_READS: f64 = 0.36;
    pub const R2_GB_MONTH: f64 = 0.0185;
    pub const D1_GB_MONTH: f64 = 0.75;
}
const NOTE: &str = "an estimate at Cloudflare's list prices, without the plan's allowances: this month so far, and a whole month of storage at its present size; every hit is priced as a read from R2; CPU time, rows read, logs and the plan itself are left out";

fn used() -> Stmt {
    Stmt::new(sql!("SELECT bytes AS r2_bytes, objects AS r2_objects, puts, iif(day = ${TODAY}, puts_today, 0) AS puts_today,
			requests, rows, gets, hits, refused, agreed, (SELECT count(*) FROM disagreements) AS disagreements FROM state"))
}

/// What the project uses, beside its limits. Reads no table that grows with the cache, since anyone with a token may ask.
pub(crate) async fn usage<D: Db, B, O, S>(p: &Visit<'_, D, B, O>) -> Result<Answer<S>> {
    let project = p.project;
    let done = project
        .db
        .batch(vec![
            used(),
            Stmt::new(sql!(
                "SELECT who, requests, rows FROM usage WHERE day = ${TODAY} ORDER BY who"
            )),
        ])
        .await?;
    let d1_bytes = done.size;
    let [used, today] = each(done)?;
    let state = only(used)?;
    let get = |column: &str| Json::from(state.get(column).clone());
    let dollars = [
        ("requests", number(&state, "requests") / 1e6 * prices::MILLION_REQUESTS),
        ("rows", number(&state, "rows") / 1e6 * prices::MILLION_ROWS),
        ("puts", number(&state, "puts") / 1e6 * prices::MILLION_PUTS),
        ("r2_reads", number(&state, "hits") / 1e6 * prices::MILLION_R2_READS),
        ("r2_storage", number(&state, "r2_bytes") / 1e9 * prices::R2_GB_MONTH),
        ("d1_storage", d1_bytes as f64 / 1e9 * prices::D1_GB_MONTH),
    ];
    let total: f64 = dollars.iter().map(|(_, one)| one).sum();
    let mut dollars: Map<String, Json> = dollars
        .iter()
        .map(|(name, one)| (name.to_string(), json!(one)))
        .collect();
    dollars.insert("total".into(), total.into());
    dollars.insert("prices_read".into(), prices::READ.into());
    dollars.insert("note".into(), NOTE.into());
    let text = json!({
        "r2_bytes": get("r2_bytes"), "max_bytes": project.max_bytes, "r2_objects": get("r2_objects"),
        "d1_bytes": d1_bytes, "max_d1_bytes": D1_CAP,
        "month": {
            "requests": get("requests"), "max_requests": project.max_requests,
            "rows": get("rows"), "max_rows": project.max_rows,
            "puts": get("puts"), "max_puts": project.max_puts,
            "gets": get("gets"), "hits": get("hits"), "refused": get("refused"), "agreed": get("agreed"),
        },
        "today": {
            "max_requests": per_day(project.max_requests), "max_rows": per_day(project.max_rows),
            "puts": get("puts_today"), "max_puts": per_day(project.max_puts),
            "who": today.rows.into_iter().map(Json::from).collect::<Vec<_>>(),
        },
        "disagreements": get("disagreements"),
        "dollars": dollars,
    })
    .to_string();
    let mut answer = Answer::new(200, "usage");
    answer.body = Some(Body::Bytes(text.into_bytes()));
    Ok(answer)
}

/// What a program tells about a project beside its answers, in bytes.
pub struct Figures {
    pub blobs: i64,
    pub database: i64,
    pub max_bytes: i64,
    /// Seconds since the last finished run.
    pub age: i64,
}

pub(crate) async fn figures<D: Db, B>(p: &Project<D, B>) -> Result<Figures> {
    let done = p.db.batch(vec![used()]).await?;
    let database = done.size;
    let [used] = each(done)?;
    Ok(Figures {
        blobs: only(used)?.int("r2_bytes"),
        database,
        max_bytes: p.max_bytes,
        age: condition(p).await?.age,
    })
}

fn number(row: &Row, column: &str) -> f64 {
    match row.get(column) {
        Value::Int(number) => *number as f64,
        Value::Real(number) => *number,
        _ => 0.0,
    }
}
