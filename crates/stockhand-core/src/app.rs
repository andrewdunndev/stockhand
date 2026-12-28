use std::collections::BTreeMap;

use serde_json::{Map, Value as Json, json};

use crate::cache::{
    Answer, Body, Counts, MAX_RESULT, Project, SAMPLE, Visit, condition, get_file, is_spent, long_result, maintain,
    wants_room,
};
use crate::config::{self, Config};
use crate::identity::{Access, Gitlab, Identify, mistakes_in};
use crate::lookup::Behind;
use crate::result::is_hash;
use crate::usage::{self, Figures};
use crate::{Blobs, Db, Error, Outside, Result};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const RUN_OVERDUE: i64 = 3 * 3600;

/// All projects of one cache.
pub struct Site<D, B> {
    /// The cache's host name. CI tokens must be made for it.
    pub host: Option<String>,
    /// By name, each with its stores or with what is wrong with its settings.
    pub projects: BTreeMap<String, Result<Opened<D, B>>>,
}

impl<D, B> Site<D, B> {
    /// What a CI token for this project must be made for. From the settings: the request's host is the client's word.
    fn audience(&self, project: &str) -> Option<String> {
        let host = self.host.as_ref()?;
        Some(format!("https://{host}/{project}"))
    }
}

pub struct Opened<D, B> {
    config: Config,
    project: Project<D, B>,
}

/// The limits of a project whose settings name none.
pub struct Defaults {
    pub max_bytes: i64,
    pub max_puts: i64,
    pub max_requests: i64,
    pub max_rows: i64,
}

pub fn open<D, B>(name: &str, config: &Json, defaults: &Defaults, db: D, bucket: B) -> Result<Opened<D, B>> {
    // The first, as the Worker does.
    let config = config::read(config).map_err(|mistakes| {
        let mistake = mistakes.into_iter().next().unwrap_or_default();
        Error(format!("project {name}: {mistake}"))
    })?;
    let project = Project {
        name: name.into(),
        db,
        bucket,
        max_bytes: config.max_bytes.unwrap_or(defaults.max_bytes),
        max_puts: config.max_puts.unwrap_or(defaults.max_puts),
        max_requests: config.max_requests.unwrap_or(defaults.max_requests),
        max_rows: config.max_rows.unwrap_or(defaults.max_rows),
        removed: config.removed.clone(),
    };
    Ok(Opened { config, project })
}

/// Every mistake in one project's settings, for a program that only checks them.
pub fn mistakes(config: &Json) -> Vec<String> {
    let mut all = config::read(config).err().unwrap_or_default();
    if let Some(rules) = config.get("ci_rules").filter(|rules| !rules.is_null()) {
        all.extend(mistakes_in(rules));
    }
    all
}

/// Logs every mistake in the projects' settings, for a program that reads them once.
pub fn tell_mistakes<D, B, O: Outside>(site: &Site<D, B>, who: &Gitlab<O>, out: &impl Outside) {
    for (name, opened) in &site.projects {
        let checked = match opened {
            Ok(opened) => match &opened.config.ci_rules {
                // This one logs by itself.
                Some(rules) => who.usable(rules, site.audience(name).as_deref()).map(|_| ()),
                None => Ok(()),
            },
            Err(mistake) => Err(mistake.clone()),
        };
        if let Err(Error(error)) = checked {
            let line = json!({ "project": name, "kind": "config", "error": error });
            out.log(true, &line.to_string());
        }
    }
}

/// A request without its body.
pub struct Head<'a> {
    pub method: &'a str,
    pub path: &'a str,
    /// The Authorization header.
    pub login: Option<&'a str>,
    /// The Content-Length header.
    pub length: Option<&'a str>,
}

pub struct Served<S> {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Option<Body<S>>,
    /// Only if the login was valid: strangers may ask for any name.
    pub project: Option<String>,
    /// `ac`, `cas`, `usage`, or `other` for any other path.
    pub kind: String,
    /// Whether it was refused for want of room, which `tick` may make.
    pub wants_room: bool,
}

type Line = Map<String, Json>;

/// One request in 1,000 stands for all of them, in the month's count and in the log of refusals.
fn is_sampled(out: &impl Outside) -> bool {
    out.chance() * (SAMPLE as f64) < 1.0
}

/// Answers a request, and may leave its body unread. The caller must not stop it when the client hangs up: an upload
/// would end between its object and its row.
pub async fn serve<D: Db, B: Blobs, O: Outside>(
    site: &Site<D, B>,
    cloud: &impl Behind<D, B, O>,
    head: Head<'_>,
    body: &mut B::Body,
    who: &impl Identify,
    out: &O,
) -> Served<B::Body> {
    let start = out.now();
    let sampled = is_sampled(out);
    let mut line = Line::new();
    line.insert("method".into(), head.method.into());
    let mut headers = vec![("Cache-Control", "private, no-store".to_string())];
    let routed = route(site, cloud, &head, body, who, out, sampled, &mut line, &mut headers).await;
    let answer = routed.unwrap_or_else(|Error(error)| {
        line.insert("error".into(), error.into());
        Answer::new(
            503,
            "the cache failed on this request, the reason is in the cache's log",
        )
    });
    // What a flood is made of: strangers, and a project over its requests. A line for each would cost more than the refusal.
    let flood = is_spent(&answer) || (!line.contains_key("who") && answer.status < 500);
    if !flood || sampled {
        let mut line = line.clone();
        let mut add = |name: &str, value: Json| line.insert(name.into(), value);
        add("status", answer.status.into());
        add("outcome", answer.outcome.as_ref().into());
        if let Some(error) = &answer.error {
            add("error", error.as_str().into());
        }
        for (name, member) in [("writer", &answer.writer), ("confirmed", &answer.confirmed)] {
            if !member.is_empty() {
                add(name, member.as_str().into());
            }
        }
        if answer.agreed {
            add("agreed", true.into());
        }
        if let Some(bytes) = answer.bytes {
            add("bytes", bytes.into());
        }
        if let Some(from) = answer.from {
            add("from", from.into());
        }
        if flood {
            add("sampled", SAMPLE.into());
        }
        add("ms", (out.now() - start).into());
        out.log(line.contains_key("error"), &Json::Object(line).to_string());
    }
    let wants_room = wants_room(&answer);
    if answer.status == 401 {
        headers.push(("WWW-Authenticate", r#"Basic realm="stockhand""#.into()));
    }
    if answer.status == 405 {
        let usage = line.get("kind").is_some_and(|kind| kind == "usage");
        headers.push(("Allow", if usage { "GET" } else { "GET, PUT" }.into()));
    }
    if head.method == "PUT" && answer.status == 200 {
        headers.push(("X-Stockhand-Outcome", answer.outcome.to_string()));
    }
    if !answer.writer.is_empty() {
        headers.push(("X-Stockhand-Writer", answer.writer));
    }
    if !answer.confirmed.is_empty() {
        headers.push(("X-Stockhand-Confirmed", answer.confirmed));
    }
    let (kind, body) = match answer.body {
        Some(body) if line.contains_key("hash") => ("application/octet-stream", Some(body)),
        Some(body) => ("application/json", Some(body)),
        None if answer.status == 200 => ("", None),
        None => (
            "text/plain;charset=UTF-8",
            Some(Body::Bytes(format!("{}\n", answer.outcome).into())),
        ),
    };
    if body.is_some() {
        headers.push(("Content-Type", kind.into()));
    }
    let word = |name: &str| line.get(name).and_then(Json::as_str).map(String::from);
    Served {
        status: answer.status,
        headers,
        body,
        project: word("project").filter(|_| line.contains_key("who")),
        kind: word("kind").unwrap_or("other".into()),
        wants_room,
    }
}

/// `/<project>/usage`, `/<project>/ac/<sha256>` or `/<project>/cas/<sha256>`: the project, the kind and the hash.
fn parse(path: &str) -> Option<(&str, &str, Option<&str>)> {
    let (name, rest) = path.strip_prefix('/')?.split_once('/')?;
    let letters = name
        .bytes()
        .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'));
    if !letters || !name.starts_with(|first: char| first.is_ascii_lowercase()) {
        return None;
    }
    match rest.split_once('/') {
        None if rest == "usage" => Some((name, rest, None)),
        Some((kind @ ("ac" | "cas"), hash)) if is_hash(hash) => Some((name, kind, Some(hash))),
        _ => None,
    }
}

#[expect(clippy::too_many_arguments, reason = "the parts of one request")]
async fn route<D: Db, B: Blobs, O: Outside>(
    site: &Site<D, B>,
    cloud: &impl Behind<D, B, O>,
    head: &Head<'_>,
    body: &mut B::Body,
    who: &impl Identify,
    out: &O,
    sampled: bool,
    line: &mut Line,
    headers: &mut Vec<(&'static str, String)>,
) -> Result<Answer<B::Body>> {
    if head.path == "/healthz" && head.method == "GET" {
        return health(site).await;
    }
    let Some((name, kind, hash)) = parse(head.path) else {
        let outcome = "no such path, use /<project>/ac/<sha256>, /<project>/cas/<sha256> or /<project>/usage";
        return Ok(Answer::new(404, outcome));
    };
    line.insert("project".into(), name.into());
    line.insert("kind".into(), kind.into());
    if let Some(hash) = hash {
        line.insert("hash".into(), hash.into());
    }
    let get = head.method == "GET";
    if !get && kind == "usage" {
        return Ok(Answer::new(405, "only GET"));
    }
    if !get && head.method != "PUT" {
        return Ok(Answer::new(405, "only GET and PUT"));
    }

    // An unknown project looks like a bad token, so that names do not leak.
    let refused = || {
        Answer::new(
            401,
            "no valid token for this project, check the netrc entry for this host",
        )
    };
    let Some(opened) = site.projects.get(name) else {
        return Ok(refused());
    };
    let Opened { config, project } = opened.as_ref().map_err(Error::clone)?;
    let Some(login) = cloud.login(head.login.unwrap_or_default()) else {
        return Ok(refused());
    };
    let head = &Head {
        login: Some(&login),
        ..*head
    };
    let audience = site.audience(name);
    let Some(identity) = who.identify(head.login, config, audience.as_deref()).await? else {
        return Ok(refused());
    };
    line.insert("who".into(), identity.name.into());
    let mut visit = Visit {
        project,
        who: identity.who,
        writer: identity.writer,
        max_requests_day: identity.max_requests_day,
        max_rows_day: identity.max_rows_day,
        out,
        seen: None,
        late: false,
    };
    let answer = match hash {
        None => usage::usage(&visit).await,
        Some(hash) if get && kind == "cas" => get_file(&mut visit, hash).await,
        Some(hash) if get => cloud.lookup(&mut visit, hash, head.login.unwrap_or_default()).await,
        Some(_) if identity.access != Access::Write => Ok(Answer::new(403, "this token may only read")),
        Some(hash) => upload(cloud, head, body, &mut visit, kind, hash, line).await,
    };
    // Only for a valid identity, or a stranger could use up the project's month.
    if sampled {
        let lookup = get && hash.is_some();
        let status = answer.as_ref().map_or(0, |answer| answer.status);
        let agreed = answer.as_ref().is_ok_and(|answer| answer.agreed);
        let if_so = |so: bool| if so { SAMPLE } else { 0 };
        let add = Counts {
            requests: SAMPLE,
            rows: 0,
            gets: if_so(lookup),
            hits: if_so(lookup && status == 200),
            refused: if_so(status == 507),
            agreed: if_so(agreed),
        };
        cloud.count(&visit, add).await;
    }
    let answer = answer?;
    let epoch = cloud.epoch(&visit).await?;
    headers.extend(epoch.map(|epoch| ("X-Stockhand-Epoch", epoch)));
    Ok(answer)
}

async fn upload<D: Db, B: Blobs, O: Outside>(
    cloud: &impl Behind<D, B, O>,
    head: &Head<'_>,
    body: &mut B::Body,
    visit: &mut Visit<'_, D, B, O>,
    kind: &str,
    hash: &str,
    line: &mut Line,
) -> Result<Answer<B::Body>> {
    let Some(size) = head.length.and_then(|length| length.parse::<i64>().ok()) else {
        return Ok(Answer::new(411, "send a Content-Length"));
    };
    line.insert("bytes".into(), size.into());
    let login = head.login.unwrap_or_default();
    if kind == "cas" {
        return cloud.put_file(visit, hash, size, body, login).await;
    }
    if size > MAX_RESULT {
        return Ok(long_result());
    }
    let result = visit.project.bucket.read(body).await?;
    cloud.put_result(visit, hash, result, login).await
}

/// Red without a project, and when a project's timer has not finished a run for 3 hours. Says nothing about which.
/// A project over its requests or rows is no fault, so it is only counted.
async fn health<D: Db, B, S>(site: &Site<D, B>) -> Result<Answer<S>> {
    let mut all = vec![];
    for opened in site.projects.values() {
        let opened = opened.as_ref().map_err(Error::clone)?;
        all.push(condition(&opened.project).await?);
    }
    let Some(age) = all.iter().map(|one| one.age).max() else {
        return Ok(Answer::new(503, "no project is configured, add one to the settings"));
    };
    let (status, outcome) = if age > RUN_OVERDUE {
        (503, "timer overdue")
    } else {
        (200, "healthy")
    };
    let text = json!({
        "version": VERSION,
        "seconds_since_last_run": age,
        "projects_over_budget": all.iter().filter(|one| one.spent).count(),
    });
    let mut answer = Answer::new(status, outcome);
    answer.body = Some(Body::Bytes(text.to_string().into()));
    Ok(answer)
}

/// What each project holds, by name. One whose settings are wrong has no figures.
pub async fn figures<D: Db, B>(site: &Site<D, B>) -> Vec<(&str, Result<Figures>)> {
    let mut all = vec![];
    for (name, opened) in &site.projects {
        if let Ok(opened) = opened {
            all.push((name.as_str(), usage::figures(&opened.project).await));
        }
    }
    all
}

/// The hourly timer. One project's error does not stop the next.
pub async fn tick<D: Db, B: Blobs>(site: &Site<D, B>, out: &impl Outside) {
    for (name, opened) in &site.projects {
        let start = out.now();
        let ran = match opened {
            Ok(opened) => maintain(&opened.project).await.map(|run| {
                let project = &opened.project;
                let reached = |used: &str, cap: i64| {
                    let used = run.get(used).and_then(Json::as_f64);
                    used.unwrap_or_default() >= cap as f64
                };
                let over = reached("requests", project.max_requests) || reached("rows", project.max_rows);
                (run, over)
            }),
            Err(mistake) => Err(mistake.clone()),
        };
        let mut line = Line::new();
        line.insert("project".into(), name.as_str().into());
        line.insert("kind".into(), "timer".into());
        let failed = match ran {
            Ok((run, over)) => {
                line.extend(run);
                if over {
                    line.insert("over_budget".into(), true.into());
                }
                over
            }
            Err(Error(error)) => {
                line.insert("error".into(), error.into());
                true
            }
        };
        line.insert("ms".into(), (out.now() - start).into());
        out.log(failed, &Json::Object(line).to_string());
    }
}
