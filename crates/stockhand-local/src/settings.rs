use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;

use serde_json::{Map, Value as Json};
use stockhand_core::{Error, Result};

const KEYS: [&str; 5] = ["host", "listen", "metrics", "data", "projects"];

/// The program's one file.
pub struct Settings {
    /// The host name that CI tokens are made for.
    pub host: Option<String>,
    pub listen: SocketAddr,
    /// Of its own, since the names of projects must not leak.
    pub metrics: Option<SocketAddr>,
    pub data: PathBuf,
    /// Each as it stands in the file. The core reads it.
    pub projects: BTreeMap<String, Json>,
}

impl Settings {
    pub fn read(path: &str) -> Result<Self> {
        let wrong = |error: String| Error(format!("{path}: {error}"));
        let text = std::fs::read_to_string(path).map_err(|error| wrong(error.to_string()))?;
        let json: Json = serde_json::from_str(&text).map_err(|error| wrong(format!("this is not JSON: {error}")))?;
        let Json::Object(entries) = json else {
            return Err(wrong("the settings must be a JSON object".into()));
        };
        parse(entries).map_err(wrong)
    }
}

fn parse(mut entries: Map<String, Json>) -> std::result::Result<Settings, String> {
    if let Some(unknown) = entries.keys().find(|key| !KEYS.contains(&key.as_str())) {
        return Err(format!(
            "the settings have only the keys {}, not {unknown}",
            KEYS.join(", ")
        ));
    }
    let projects = match entries.remove("projects") {
        Some(Json::Object(projects)) if !projects.is_empty() => projects,
        Some(Json::Object(_)) | None => return Err("no project is configured, add one to projects".into()),
        Some(_) => return Err("projects must be a JSON object, with a project's settings under its name".into()),
    };
    if let Some(name) = projects.keys().find(|name| !is_name(name)) {
        return Err(format!(
            "projects: {name:?} cannot be a project, use small letters, digits and dashes, and begin with a letter"
        ));
    }
    let text = |key: &str| match entries.get(key) {
        None => Ok(None),
        Some(Json::String(text)) if !text.is_empty() => Ok(Some(text.as_str())),
        Some(_) => Err(format!("{key} must be a text")),
    };
    let address = |key: &str, text: &str| {
        let parsed = text.parse::<SocketAddr>();
        parsed.map_err(|_| format!("{key} must be an IP address and a port, such as 0.0.0.0:8080, not {text}"))
    };
    Ok(Settings {
        host: text("host")?.map(String::from),
        listen: address("listen", text("listen")?.unwrap_or("0.0.0.0:8080"))?,
        metrics: text("metrics")?.map(|text| address("metrics", text)).transpose()?,
        data: text("data")?.unwrap_or("/data").into(),
        projects: projects.into_iter().collect(),
    })
}

/// As it can stand in a path of the cache.
fn is_name(name: &str) -> bool {
    let known = |byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-');
    name.starts_with(|first: char| first.is_ascii_lowercase()) && name.bytes().all(known)
}
