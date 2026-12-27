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

/// The settings, or everything that is wrong with them.
pub fn read(config: &Json) -> Result<Config, Vec<String>> {
    let mut wrong = vec![];
    if !known_keys("it", config, &[LIMITS, LISTS].concat(), &mut wrong) {
        return Err(wrong);
    }
    whole_numbers("", config, &LIMITS, &mut wrong);
    for key in ["readers", "farm", "removed"] {
        if get(config, key).is_some_and(|value| !value.is_array()) {
            wrong.push(format!("{key} must be a list"));
        }
    }
    let mut readers = vec![];
    for one in list(config, "readers") {
        readers.extend(reader(one, &mut wrong));
    }
    let removed = list(config, "removed");
    let members = farm(list(config, "farm"), removed, &mut wrong);
    let bad = removed.iter().filter(|name| !is_member(Some(name)));
    wrong.extend(bad.map(|name| bad_name("removed", Some(name))));
    if !wrong.is_empty() {
        return Err(wrong);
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

fn reader(reader: &Json, wrong: &mut Vec<String>) -> Option<Reader> {
    if !known_keys("a reader", reader, &["name", "sha256", "max_requests_day"], wrong) {
        return None;
    }
    whole_numbers("readers: ", reader, &["max_requests_day"], wrong);
    let name = text(reader, "name");
    if name.is_empty() {
        wrong.push("readers: each needs a name".into());
    }
    if TAKEN.contains(&name) {
        wrong.push(format!("readers: {name} is taken, use another name"));
    }
    Some(Reader {
        name: name.into(),
        sha256: text(reader, "sha256").into(),
        max_requests_day: number(reader, "max_requests_day"),
    })
}

fn farm(farm: &[Json], removed: &[Json], wrong: &mut Vec<String>) -> Vec<Member> {
    let mut members: Vec<Member> = vec![];
    for one in farm {
        let known = ["member", "runners", "max_requests_day", "max_rows_day"];
        if !known_keys("a farm member", one, &known, wrong) {
            continue;
        }
        whole_numbers("farm: ", one, &["max_requests_day", "max_rows_day"], wrong);
        let member = text(one, "member");
        if !is_member(one.get("member")) {
            wrong.push(bad_name("farm", one.get("member")));
        } else if members.iter().any(|other| other.member == member) {
            wrong.push(format!("farm: {member} is there twice, list all runners in one entry"));
        } else if removed.iter().any(|name| name == member) {
            wrong.push(format!("{member} is in farm and in removed, take the name out of one"));
        }
        let ids = one.get("runners").and_then(Json::as_array);
        let ids = ids.and_then(|ids| ids.iter().map(whole).collect::<Option<Vec<_>>>());
        if ids.is_none() {
            wrong.push(format!(
                "farm: runners of {member} must be a list of runner IDs, as numbers without quotes"
            ));
        }
        let mut runners = vec![];
        for runner in ids.unwrap_or_default() {
            if runners.contains(&runner) || members.iter().any(|other| other.runners.contains(&runner)) {
                wrong.push(format!(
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
    members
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

/// Adds what is wrong with a value's keys. False if it is no object, so that nothing in it can be looked at.
fn known_keys(what: &str, value: &Json, known: &[&str], wrong: &mut Vec<String>) -> bool {
    let mut tell = |unknown: &str| {
        wrong.push(format!("{what} has only the keys {}, not {unknown}", known.join(", ")));
    };
    match value {
        Json::Object(entries) => {
            let unknown = entries.keys().filter(|key| !known.contains(&key.as_str()));
            unknown.for_each(|key| tell(key));
            true
        }
        // Its first key, for JavaScript.
        Json::Array(entries) if !entries.is_empty() => {
            tell("0");
            false
        }
        Json::Array(_) => true,
        _ => {
            wrong.push(format!("{what} must be a JSON object"));
            false
        }
    }
}

fn whole_numbers(before: &str, value: &Json, keys: &[&str], wrong: &mut Vec<String>) {
    let bad = |key: &&&str| value.get(key).is_some_and(|number| whole(number).is_none());
    let bad = keys.iter().filter(bad);
    wrong.extend(bad.map(|key| format!("{before}{key} must be a whole number")));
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
