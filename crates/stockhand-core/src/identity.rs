use std::collections::HashSet;
use std::sync::Mutex;

use base64::Engine;
use base64::alphabet;
use base64::engine::general_purpose::{GeneralPurpose, NO_PAD, STANDARD, URL_SAFE_NO_PAD};
use rsa::{BoxedUint, Pkcs1v15Sign, PublicKey};
use serde_json::{Map, Value as Json, json};
use sha2::{Digest, Sha256};

use crate::cache::sha256;
use crate::config::{Config, whole};
use crate::{Error, Outside, Result, failed, lock};

const GITLAB: &str = "https://gitlab.com";
const KEYS_URL: &str = "https://gitlab.com/oauth/discovery/keys";
/// Without all of these, a tag, a merge request, a fork or a pipeline started by hand could write.
const WRITE_NEEDS: [&str; 5] = ["project_id", "ref_path", "ref_type", "ref_protected", "pipeline_source"];
const NO_LIST: &str = "ci_rules must be a list";
const KEYS_MAX_AGE: i64 = 3_600_000;
const KEYS_PAUSE: i64 = 10_000;
/// Milliseconds that `Outside::fetch` may take.
pub const KEYS_TIMEOUT: i64 = 5000;
const KEYS_AT_ONCE: usize = 4;
const KEYS_LOOK: u32 = 100;

#[derive(Clone, Copy, PartialEq)]
pub enum Access {
    Read,
    Write,
}

pub struct Identity {
    /// For the log.
    pub name: String,
    pub access: Access,
    /// Whose day its requests count in: a reader, a farm member, or `ci` for any other job.
    pub who: String,
    /// The farm member who writes, or ''.
    pub writer: String,
    pub max_requests_day: Option<i64>,
    pub max_rows_day: Option<i64>,
}

pub trait Identify {
    /// Who sent this request, by its Authorization header, or None. Fails when only GitLab's keys could tell.
    /// `audience` is what an ID token for this project must be made for, None if the cache does not know its host.
    async fn identify(&self, login: Option<&str>, config: &Config, audience: Option<&str>) -> Result<Option<Identity>>;
}

/// Readers by their tokens, and CI jobs by GitLab's signature.
pub struct Gitlab<O> {
    out: O,
    /// The mistakes already logged: once is enough, and strangers could ask for more.
    told: Mutex<HashSet<String>>,
    keys: Mutex<Keys>,
}

#[derive(Default)]
struct Keys {
    /// None until a fetch has brought some.
    set: Option<Vec<Json>>,
    fetched: i64,
    tried: i64,
    /// The fetches under way, each with its number.
    asking: Vec<(u64, i64)>,
    last: u64,
}

impl<O: Outside> Identify for Gitlab<O> {
    async fn identify(&self, login: Option<&str>, config: &Config, audience: Option<&str>) -> Result<Option<Identity>> {
        let Some(token) = login.and_then(password).filter(|token| !token.is_empty()) else {
            return Ok(None);
        };
        let hash = sha256(token.as_bytes());
        if let Some(reader) = config.readers.iter().find(|reader| reader.sha256 == hash) {
            return Ok(Some(Identity {
                name: reader.name.clone(),
                access: Access::Read,
                who: reader.name.clone(),
                writer: String::new(),
                max_requests_day: reader.max_requests_day,
                max_rows_day: None,
            }));
        }
        match &config.ci_rules {
            Some(rules) => self.identify_job(&token, rules, config, audience).await,
            None => Ok(None),
        }
    }
}

impl<O: Outside> Gitlab<O> {
    pub fn new(out: O) -> Self {
        Gitlab {
            out,
            told: Mutex::default(),
            keys: Mutex::default(),
        }
    }

    /// The rules, or None if a mistake refuses every job. The mistake is logged.
    pub(crate) fn usable<'a>(&self, rules: &'a Json, audience: Option<&str>) -> Result<Option<&'a [Json]>> {
        let rules = rules.as_array().ok_or(Error(NO_LIST.into()))?;
        let wrong = match audience {
            Some(_) => rules.iter().flat_map(mistakes).next(),
            None => Some("set HOST to the cache's host name".into()),
        };
        if let Some(wrong) = wrong {
            let error = format!("CI is refused for {}: {wrong}", audience.unwrap_or("every project"));
            if lock(&self.told).insert(error.clone()) {
                self.out
                    .log(true, &json!({ "kind": "config", "error": error }).to_string());
            }
            return Ok(None);
        }
        Ok(Some(rules))
    }

    /// The only place that may answer `Access::Write`.
    async fn identify_job(
        &self,
        token: &str,
        rules: &Json,
        config: &Config,
        audience: Option<&str>,
    ) -> Result<Option<Identity>> {
        let Some(rules) = self.usable(rules, audience)? else {
            return Ok(None);
        };
        let Some(claims) = self.verify(token).await? else {
            return Ok(None);
        };
        // A list that has our audience among others is not enough.
        if claims.get("aud").and_then(Json::as_str) != audience {
            return Ok(None);
        }
        let fits = |rule: &&Json| {
            let wanted = rule.get("claims").and_then(Json::as_object);
            wanted.is_some_and(|wanted| wanted.iter().all(|(name, value)| claims.get(name) == Some(value)))
        };
        let matches: Vec<&Json> = rules.iter().filter(fits).collect();
        if matches.is_empty() {
            return Ok(None);
        }
        // GitLab sends this ID as a number, unlike all others.
        let own = claims.get("runner_environment").and_then(Json::as_str) == Some("self-hosted");
        let runner = claims.get("runner_id").filter(|_| own).and_then(whole);
        let farm = config.farm.as_deref();
        let on = |runner: i64| farm?.iter().find(|one| one.runners.contains(&runner));
        let member = runner.and_then(on);
        let may_write = matches
            .iter()
            .any(|rule| rule.get("access").and_then(Json::as_str) == Some("write"));
        let writes = may_write && (farm.is_none() || member.is_some());
        let job = match claims.get("job_id") {
            Some(Json::String(id)) => id.clone(),
            Some(id) => id.to_string(),
            None => "undefined".into(),
        };
        Ok(Some(Identity {
            name: format!("job {job}"),
            access: if writes { Access::Write } else { Access::Read },
            who: member.map_or("ci".into(), |member| member.member.clone()),
            writer: member.map(|member| member.member.clone()).unwrap_or_default(),
            max_requests_day: member.and_then(|member| member.max_requests_day),
            max_rows_day: member.and_then(|member| member.max_rows_day),
        }))
    }

    /// The claims of a token that GitLab signed and that is valid now, or None. By hand, since only one algorithm and
    /// one issuer count.
    async fn verify(&self, token: &str) -> Result<Option<Map<String, Json>>> {
        let parts: Vec<&str> = token.split('.').collect();
        let [head, payload, signature] = parts.as_slice() else {
            return Ok(None);
        };
        let Some(header) = object(head) else {
            return Ok(None);
        };
        // `crit` names what a reader must understand, and we know none of it.
        if header.get("alg").and_then(Json::as_str) != Some("RS256") || header.contains_key("crit") {
            return Ok(None);
        }
        let Ok(signature) = URL_SAFE_NO_PAD.decode(signature) else {
            return Ok(None);
        };
        let Some(key) = self.gitlab_key(header.get("kid")).await? else {
            return Ok(None);
        };
        let hash = Sha256::digest(format!("{head}.{payload}"));
        if public_key(&key)?
            .verify(Pkcs1v15Sign::new::<Sha256>(), &hash, &signature)
            .is_err()
        {
            return Ok(None);
        }
        let now = (self.out.now() / 1000) as f64;
        Ok(object(payload).filter(|claims| is_valid(claims, now)))
    }

    /// The key that signed a token: from memory, or fetched if ours are old or lack it.
    async fn gitlab_key(&self, kid: Option<&Json>) -> Result<Option<Json>> {
        let known = {
            let keys = lock(&self.keys);
            let fresh = self.out.now() - keys.fetched < KEYS_MAX_AGE;
            keys.set.as_ref().filter(|_| fresh).map(|set| matching(set, kid))
        };
        match known {
            Some(Match::One(key)) => return Ok(Some(key)),
            Some(Match::Many) => return Ok(None),
            Some(Match::None) | None => {}
        }
        self.fetch_keys().await;
        match &lock(&self.keys).set {
            None => Err(Error("GitLab's keys are not reachable".into())),
            Some(set) => Ok(match matching(set, kid) {
                Match::One(key) => Some(key),
                Match::Many | Match::None => None,
            }),
        }
    }

    /// Pauses between tries, so that wrong tokens cannot make us ask each time. Old keys stay if GitLab is down.
    async fn fetch_keys(&self) {
        let now = self.out.now();
        // This request's number among the fetches, or the last try if there are enough.
        let turn = {
            let mut keys = lock(&self.keys);
            if now - keys.tried < KEYS_PAUSE {
                return;
            }
            // Without keys, a few requests may ask at once: in a Worker they cannot await one another's fetch.
            if keys.set.is_some() {
                keys.tried = now;
            }
            // By age, since a request that is cut off never takes its own entry out.
            keys.asking.retain(|(_, since)| now - since < KEYS_TIMEOUT);
            if keys.asking.len() >= KEYS_AT_ONCE {
                Err(keys.tried)
            } else {
                keys.last += 1;
                let mine = keys.last;
                keys.asking.push((mine, now));
                Ok(mine)
            }
        };
        let mine = match turn {
            Ok(mine) => mine,
            Err(before) => {
                // Bazel opens many connections at once, and may drop the cache after a few errors. So look, on
                // this request's own timer, until one of the others has the keys or has failed.
                let waits = || {
                    let keys = lock(&self.keys);
                    keys.set.is_none() && keys.tried == before
                };
                while waits() && self.out.now() - now < KEYS_TIMEOUT {
                    self.out.sleep(KEYS_LOOK).await;
                }
                return;
            }
        };
        let fetched = self.out.fetch(KEYS_URL).await.and_then(|body| key_set(&body));
        if let Err(error) = &fetched {
            self.out
                .log(true, &json!({ "kind": "keys", "error": error.0 }).to_string());
        }
        let now = self.out.now();
        let mut keys = lock(&self.keys);
        if let Ok(set) = fetched {
            keys.set = Some(set);
            keys.fetched = now;
        }
        keys.tried = now;
        keys.asking.retain(|(number, _)| *number != mine);
    }
}

/// What is wrong with a rule. A mistake must never make a rule wider.
fn mistakes(rule: &Json) -> Vec<String> {
    let Some(entries) = rule.as_object() else {
        return vec!["ci_rules: a rule must be a JSON object".into()];
    };
    let mut wrong = vec![];
    let known = |key: &str| ["issuer", "claims", "access"].contains(&key);
    for unknown in entries.keys().filter(|key| !known(key)) {
        wrong.push(format!(
            "ci_rules: a rule has only issuer, claims and access, not {unknown}"
        ));
    }
    let text = |key: &str| entries.get(key).and_then(Json::as_str).unwrap_or_default();
    if text("issuer") != GITLAB {
        wrong.push(format!("ci_rules: issuer must be {GITLAB}"));
    }
    let access = text("access");
    // Anyone on gitlab.com can get a token for our audience, so every rule must name its project.
    let needs = match access {
        "read" => &["project_id"],
        "write" => &WRITE_NEEDS[..],
        _ => {
            wrong.push("ci_rules: access must be read or write".into());
            &[]
        }
    };
    let none = Map::new();
    let claims = entries.get("claims").and_then(Json::as_object).unwrap_or(&none);
    for missing in needs.iter().filter(|name| !claims.contains_key(**name)) {
        wrong.push(format!("ci_rules: a {access} rule needs the claim {missing}"));
    }
    if !claims.values().all(Json::is_string) {
        wrong.push("ci_rules: each claim must be a string".into());
    }
    let other = |name: &str, value: &str| claims.get(name).is_some_and(|claim| claim.as_str() != Some(value));
    if access == "write" && (other("ref_type", "branch") || other("ref_protected", "true")) {
        wrong.push(r#"ci_rules: a write rule needs ref_type "branch" and ref_protected "true""#.into());
    }
    wrong
}

/// Every mistake in `ci_rules`.
pub(crate) fn mistakes_in(rules: &Json) -> Vec<String> {
    match rules.as_array() {
        Some(rules) => rules.iter().flat_map(mistakes).collect(),
        None => vec![NO_LIST.into()],
    }
}

/// A part of a token that is a JSON object.
fn object(part: &str) -> Option<Map<String, Json>> {
    let bytes = URL_SAFE_NO_PAD.decode(part).ok()?;
    match serde_json::from_slice(&bytes) {
        Ok(Json::Object(object)) => Some(object),
        _ => None,
    }
}

/// Whether GitLab issued these claims, and they hold at `now`. A token that never expires does not.
fn is_valid(claims: &Map<String, Json>, now: f64) -> bool {
    // None if it is there and no number.
    let time = |name: &str, missing: f64| claims.get(name).map_or(Some(missing), Json::as_f64);
    claims.get("iss").and_then(Json::as_str) == Some(GITLAB)
        && time("iat", now).is_some()
        && time("nbf", now).is_some_and(|from| from <= now)
        && time("exp", now).is_some_and(|until| until > now)
}

fn key_set(body: &[u8]) -> Result<Vec<Json>> {
    let mut set: Json = serde_json::from_slice(body).map_err(failed)?;
    match set.get_mut("keys").map(Json::take) {
        Some(Json::Array(keys)) if keys.iter().all(Json::is_object) => Ok(keys),
        _ => Err(Error("GitLab's answer is no set of keys".into())),
    }
}

enum Match {
    None,
    One(Json),
    Many,
}

/// The RSA key that may check signatures and has the token's `kid`. A token may leave `kid` out if there is only one.
fn matching(set: &[Json], kid: Option<&Json>) -> Match {
    let is = |key: &Json, name: &str, wanted: &str| key.get(name).is_none_or(|value| value == wanted);
    let verifies = |key: &Json| match key.get("key_ops") {
        None => true,
        Some(uses) => uses
            .as_array()
            .is_some_and(|uses| uses.iter().any(|one| one == "verify")),
    };
    let fits = |key: &&Json| {
        key.get("kty").is_some_and(|kty| kty == "RSA")
            && kid.is_none_or(|kid| kid.is_string() && key.get("kid") == Some(kid))
            && is(key, "alg", "RS256")
            && is(key, "use", "sig")
            && verifies(key)
    };
    let mut keys = set.iter().filter(fits);
    match (keys.next(), keys.next()) {
        (None, _) => Match::None,
        (Some(key), None) => Match::One(key.clone()),
        _ => Match::Many,
    }
}

fn public_key(key: &Json) -> Result<PublicKey> {
    let number = |name: &str| {
        let text = key.get(name).and_then(Json::as_str).unwrap_or_default();
        let bytes = URL_SAFE_NO_PAD.decode(text).map_err(failed)?;
        Ok(BoxedUint::from_be_slice_vartime(&bytes))
    };
    PublicKey::new(number("n")?, number("e")?).map_err(failed)
}

/// The most bytes of a token that a site sends on. A job's has about 2,000. In base64 this stays under 16 KB, which
/// servers take in one header.
const LONGEST: usize = 8 * 1024;

/// A login as a site sends it on: the token alone. The rest is the client's own word, and a header that is too long would
/// be refused in front of the cloud, as if that were in trouble. None if there is no token, or one that is too long.
pub fn token_only(login: &str) -> Option<String> {
    // Each character stands for one byte.
    let token: Vec<u8> = password(login)?.chars().map(|one| one as u8).collect();
    let fits = (1..=LONGEST).contains(&token.len());
    fits.then(|| format!("Basic {}", STANDARD.encode([b":", &token[..]].concat())))
}

/// The password of a Basic header. Bazel sends base64 for netrc, and base64url for a login in the URL.
fn password(header: &str) -> Option<String> {
    // Reads what `atob` reads.
    const BASE64: GeneralPurpose =
        GeneralPurpose::new(&alphabet::STANDARD, NO_PAD.with_decode_allow_trailing_bits(true));
    let (scheme, encoded) = header.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("basic") {
        return None;
    }
    let encoded = encoded.trim_start_matches(' ').replace('-', "+").replace('_', "/");
    let bare = match encoded.len() % 4 {
        0 => encoded
            .strip_suffix("==")
            .or(encoded.strip_suffix('='))
            .unwrap_or(&encoded),
        _ => &encoded,
    };
    // Each byte is one character, and those above 127 get two bytes again, as in JavaScript.
    let login: String = BASE64.decode(bare).ok()?.into_iter().map(char::from).collect();
    login.split_once(':').map(|(_, password)| password.into())
}
