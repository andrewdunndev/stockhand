use serde_json::Value as Json;

/// A project's settings, once `read` has found no mistake in them.
pub struct Config {
    pub max_bytes: Option<i64>,
    pub max_puts: Option<i64>,
    pub max_requests: Option<i64>,
    pub max_rows: Option<i64>,
    pub readers: Vec<Reader>,
    /// Checked where they are used.
    pub ci_rules: Option<Json>,
    pub farm: Option<Vec<Member>>,
    pub removed: Vec<String>,
}

pub struct Reader {
    pub name: String,
    pub sha256: String,
    pub max_requests_day: Option<i64>,
}

pub struct Member {
    pub member: String,
    pub runners: Vec<i64>,
    pub max_requests_day: Option<i64>,
    pub max_rows_day: Option<i64>,
}

const LIMITS: [&str; 4] = ["max_bytes", "max_puts", "max_requests", "max_rows"];
const LISTS: [&str; 4] = ["readers", "ci_rules", "farm", "removed"];
/// Whose requests the database counts under names of its own.
const TAKEN: [&str; 2] = ["*", "ci"];

type Checked<T> = Result<T, String>;

/// The settings, or what is wrong with them.
pub fn read(config: &Json) -> Checked<Config> {
    known_keys("it", config, &[LIMITS, LISTS].concat())?;
    whole_numbers("", config, &LIMITS)?;
    for key in ["readers", "farm", "removed"] {
        if get(config, key).is_some_and(|value| !value.is_array()) {
            return Err(format!("{key} must be a list"));
        }
    }
    let readers = list(config, "readers").iter().map(reader).collect::<Checked<_>>()?;
    let removed = list(config, "removed");
    let members = farm(list(config, "farm"), removed)?;
    if let Some(wrong) = removed.iter().find(|name| !is_member(Some(name))) {
        return Err(bad_name("removed", Some(wrong)));
    }
    Ok(Config {
        max_bytes: number(config, "max_bytes"),
        max_puts: number(config, "max_puts"),
        max_requests: number(config, "max_requests"),
        max_rows: number(config, "max_rows"),
        readers,
        ci_rules: get(config, "ci_rules").cloned(),
        farm: get(config, "farm").map(|_| members),
        removed: removed.iter().filter_map(Json::as_str).map(String::from).collect(),
    })
}

fn reader(reader: &Json) -> Checked<Reader> {
    known_keys("a reader", reader, &["name", "sha256", "max_requests_day"])?;
    whole_numbers("readers: ", reader, &["max_requests_day"])?;
    let name = text(reader, "name");
    if name.is_empty() {
        return Err("readers: each needs a name".into());
    }
    if TAKEN.contains(&name) {
        return Err(format!("readers: {name} is taken, use another name"));
    }
    Ok(Reader {
        name: name.into(),
        sha256: text(reader, "sha256").into(),
        max_requests_day: number(reader, "max_requests_day"),
    })
}

fn farm(farm: &[Json], removed: &[Json]) -> Checked<Vec<Member>> {
    let mut members: Vec<Member> = vec![];
    for one in farm {
        known_keys(
            "a farm member",
            one,
            &["member", "runners", "max_requests_day", "max_rows_day"],
        )?;
        whole_numbers("farm: ", one, &["max_requests_day", "max_rows_day"])?;
        if !is_member(one.get("member")) {
            return Err(bad_name("farm", one.get("member")));
        }
        let member = text(one, "member");
        if members.iter().any(|other| other.member == member) {
            return Err(format!("farm: {member} is there twice, list all runners in one entry"));
        }
        if removed.iter().any(|name| name == member) {
            return Err(format!("{member} is in farm and in removed, take the name out of one"));
        }
        let ids = one.get("runners").and_then(Json::as_array);
        let Some(ids) = ids.and_then(|ids| ids.iter().map(whole).collect::<Option<Vec<_>>>()) else {
            return Err(format!(
                "farm: runners of {member} must be a list of runner IDs, as numbers without quotes"
            ));
        };
        let mut runners = vec![];
        for runner in ids {
            if runners.contains(&runner) || members.iter().any(|other| other.runners.contains(&runner)) {
                return Err(format!(
                    "farm: runner {runner} is there twice, it can belong to one member only"
                ));
            }
            runners.push(runner);
        }
        members.push(Member {
            member: member.into(),
            runners,
            max_requests_day: number(one, "max_requests_day"),
            max_rows_day: number(one, "max_rows_day"),
        });
    }
    Ok(members)
}

/// A member's name goes into a header, and '!' and '*' mean something in the database.
fn is_member(name: Option<&Json>) -> bool {
    let name = name.and_then(Json::as_str).unwrap_or_default();
    let word = |char: char| char.is_ascii_alphanumeric() || "_.-".contains(char);
    name.starts_with(|first: char| first.is_ascii_alphanumeric()) && name.chars().all(word) && !TAKEN.contains(&name)
}

fn bad_name(key: &str, name: Option<&Json>) -> String {
    let name = name.map_or("undefined".into(), Json::to_string);
    format!("{key}: {name} cannot be a member, use letters, digits, dots, dashes and underscores, and not ci")
}

fn known_keys(what: &str, value: &Json, known: &[&str]) -> Checked<()> {
    let unknown = match value {
        Json::Object(entries) => entries.keys().find(|key| !known.contains(&key.as_str())),
        // Its first key, for JavaScript.
        Json::Array(entries) if !entries.is_empty() => Some(&"0".to_string()),
        Json::Array(_) => None,
        _ => return Err(format!("{what} must be a JSON object")),
    };
    unknown.map_or(Ok(()), |unknown| {
        Err(format!("{what} has only the keys {}, not {unknown}", known.join(", ")))
    })
}

fn whole_numbers(before: &str, value: &Json, keys: &[&str]) -> Checked<()> {
    let wrong = |key: &&&str| value.get(key).is_some_and(|number| whole(number).is_none());
    keys.iter()
        .find(wrong)
        .map_or(Ok(()), |wrong| Err(format!("{before}{wrong} must be a whole number")))
}

/// A whole number of at most 2^53, which may be written as 3e10.
pub fn whole(value: &Json) -> Option<i64> {
    const MOST: f64 = 9_007_199_254_740_991.0;
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MOST).then_some(number as i64)
}

/// A key's value. null counts as no value.
fn get<'a>(value: &'a Json, key: &str) -> Option<&'a Json> {
    value.get(key).filter(|value| !value.is_null())
}
fn list<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    value.get(key).and_then(Json::as_array).map_or(&[], Vec::as_slice)
}
fn number(value: &Json, key: &str) -> Option<i64> {
    value.get(key).and_then(whole)
}
fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or_default()
}
