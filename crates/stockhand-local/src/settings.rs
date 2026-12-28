use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;

use hyper::Uri;
use serde_json::{Map, Value as Json};
use stockhand_core::{Error, Result, app};

use crate::cloud::Door;

const KEYS: [&str; 6] = ["host", "listen", "metrics", "data", "upstream", "projects"];

/// The program's one file.
pub struct Settings {
    /// The host name that CI tokens are made for.
    pub host: Option<String>,
    pub listen: SocketAddr,
    /// Of its own, since the names of projects must not leak.
    pub metrics: Option<SocketAddr>,
    pub data: PathBuf,
    /// If this is a site in front of a cloud, which then has the name `host`.
    pub upstream: Option<Upstream>,
    /// Each as it stands in the file. The core reads it.
    pub projects: BTreeMap<String, Json>,
}

pub struct Upstream {
    /// `https://<host>`: every job's token names it already, so another address could only be wrong.
    pub address: String,
    pub door_file: Option<String>,
}

impl Settings {
    pub fn read(path: &str) -> Result<Self> {
        load(path)
            .and_then(|entries| parse(&entries))
            .map_err(|wrong| told(path, &wrong))
    }

    /// Fails with every mistake in the file, those inside the projects too. Starts nothing.
    pub fn check(path: &str) -> Result<()> {
        let wrong = load(path).map_or_else(|wrong| wrong, |entries| mistakes_in(&entries));
        if wrong.is_empty() {
            Ok(())
        } else {
            Err(told(path, &wrong))
        }
    }
}

type Checked<T> = std::result::Result<T, Vec<String>>;

fn told(path: &str, wrong: &[String]) -> Error {
    let lines: Vec<String> = wrong.iter().map(|wrong| format!("{path}: {wrong}")).collect();
    Error(lines.join("\n"))
}

fn load(path: &str) -> Checked<Map<String, Json>> {
    let text = std::fs::read_to_string(path).map_err(|error| vec![error.to_string()])?;
    match serde_json::from_str(&text) {
        Ok(Json::Object(entries)) => Ok(entries),
        Ok(_) => Err(vec!["the settings must be a JSON object".into()]),
        Err(error) => Err(vec![format!("this is not JSON: {error}")]),
    }
}

fn mistakes_in(entries: &Map<String, Json>) -> Vec<String> {
    let mut wrong = parse(entries).err().unwrap_or_default();
    let door = entries.get("upstream").and_then(|upstream| upstream.get("door_file"));
    if let Some(Err(Error(error))) = door.and_then(Json::as_str).map(Door::read) {
        wrong.push(error);
    }
    let projects = entries.get("projects").and_then(Json::as_object);
    for (name, config) in projects.into_iter().flatten() {
        let mistakes = app::mistakes(config).into_iter();
        wrong.extend(mistakes.map(|mistake| format!("project {name}: {mistake}")));
        if !entries.contains_key("host") && config.get("ci_rules").is_some_and(|rules| !rules.is_null()) {
            wrong.push(format!("project {name}: ci_rules need host, the name of the cache"));
        }
    }
    wrong
}

fn parse(entries: &Map<String, Json>) -> Checked<Settings> {
    let mut wrong = vec![];
    for unknown in entries.keys().filter(|key| !KEYS.contains(&key.as_str())) {
        wrong.push(format!(
            "the settings have only the keys {}, not {unknown}",
            KEYS.join(", ")
        ));
    }
    let none = Map::new();
    let projects = match entries.get("projects") {
        Some(Json::Object(projects)) if !projects.is_empty() => projects,
        Some(Json::Object(_)) | None => {
            wrong.push("no project is configured, add one to projects".into());
            &none
        }
        Some(_) => {
            wrong.push("projects must be a JSON object, with a project's settings under its name".into());
            &none
        }
    };
    for name in projects.keys().filter(|name| !is_name(name)) {
        wrong.push(format!(
            "projects: {name:?} cannot be a project, use small letters, digits and dashes, and begin with a letter"
        ));
    }
    let mut text = |key: &str| match entries.get(key) {
        None => None,
        Some(Json::String(text)) if !text.is_empty() => Some(text.as_str()),
        Some(_) => {
            wrong.push(format!("{key} must be a text"));
            None
        }
    };
    let (host, listen, metrics, data) = (text("host"), text("listen"), text("metrics"), text("data"));
    let mut address = |key: &str, text: &str| {
        let parsed = text.parse::<SocketAddr>().ok();
        if parsed.is_none() {
            wrong.push(format!(
                "{key} must be an IP address and a port, such as 0.0.0.0:8080, not {text}"
            ));
        }
        parsed
    };
    let listen = address("listen", listen.unwrap_or("0.0.0.0:8080"));
    let metrics = metrics.and_then(|text| address("metrics", text));
    let upstream = match entries.get("upstream") {
        None => None,
        Some(Json::Object(keys)) => upstream(entries.contains_key("host"), host, keys, &mut wrong),
        Some(_) => {
            wrong.push("upstream must be a JSON object, {} if the cloud has no door value".into());
            None
        }
    };
    match listen {
        Some(listen) if wrong.is_empty() => Ok(Settings {
            host: host.map(String::from),
            listen,
            metrics,
            data: data.unwrap_or("/data").into(),
            upstream,
            projects: projects.clone().into_iter().collect(),
        }),
        _ => Err(wrong),
    }
}

fn upstream(named: bool, host: Option<&str>, keys: &Map<String, Json>, wrong: &mut Vec<String>) -> Option<Upstream> {
    for unknown in keys.keys().filter(|key| *key != "door_file") {
        wrong.push(format!("upstream has only the key door_file, not {unknown}"));
    }
    let door_file = match keys.get("door_file") {
        None => None,
        Some(Json::String(path)) if !path.is_empty() => Some(path.clone()),
        Some(_) => {
            wrong.push("upstream: door_file must be the path of a file".into());
            None
        }
    };
    let Some(host) = host else {
        // One that is no text is told already.
        if !named {
            wrong.push("upstream needs host, the name of the cloud".into());
        }
        return None;
    };
    let address = format!("https://{host}");
    let parsed = address.parse::<Uri>().ok();
    if !parsed.is_some_and(|uri| uri.authority().is_some_and(|name| name == host)) {
        wrong.push(format!(
            "host must be the name of the cloud alone, such as cache.example.com, not {host}"
        ));
    }
    Some(Upstream { address, door_file })
}

/// As it can stand in a path of the cache.
fn is_name(name: &str) -> bool {
    let known = |byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-');
    name.starts_with(|first: char| first.is_ascii_lowercase()) && name.bytes().all(known)
}
