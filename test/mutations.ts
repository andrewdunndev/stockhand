import type { Plugin } from "vite";

/** Text to find in src/cache.ts, what to put there, and how often it occurs. */
export type Edit = [find: string | RegExp, replace: string, times?: number];

const CLOCK_TOUCH = `UPDATE files SET used = \${TODAY} WHERE used < \${TODAY} AND hash IN`;

/** Each breaks one rule of the cache. The race test must notice every one. */
export const mutations: Record<string, Edit[]> = {
	"the minimum age is 0": [["const GRACE = 2;", "const GRACE = 0;"]],
	"a result PUT does not count its files": [
		["AND (SELECT count(*) FROM files WHERE hash IN (SELECT value FROM json_each(?4))) = json_array_length(?4)", ""],
	],
	"files are evicted before results": [
		[/(\tfor \(;;\) \{\n\t\tconst \{ meta \}.*?\n\t\}\n)(\tfor \(;;\) \{\n\t\tconst \{ results.*?\n\t\}\n)/s, "$2$1"],
		[" AND NOT EXISTS (SELECT 1 FROM results WHERE used <= ?1)", ""],
	],
	"keys are stable": [["crypto.randomUUID()", '"00000000-0000-4000-8000-000000000000"']],
	"a result GET does not touch the files": [
		["p.db.prepare(TOUCH_FILES).bind(hash),\n\t\t\tread,", 'p.db.prepare("SELECT 1"),\n\t\t\tread,'],
	],
	"a result PUT does not touch the files": [
		["p.db.prepare(TOUCH_FILES).bind(hash),\n\t\tp.db", 'p.db.prepare("SELECT 1"),\n\t\tp.db'],
	],
	"the row is written before the object": [
		[/(\ttry \{\n\t\tawait p\.bucket\.put.*?\n\t\}\n)(\t\/\/ If this batch.*?\n\t\]\);\n)/s, "$2$1"],
	],
	"the sweep ignores age": [[".filter((object) => object.uploaded.getTime() / 1000 < now - 86400)", ""]],
	"the sweep takes what is not ours": [[".filter((object) => OUR_KEY.test(object.key))", ""]],
	// The next two go red only when midnight falls between two statements of a batch.
	"a result PUT touches the files first, by the clock": [
		[
			/(\t\tp\.db\n\t\t\t\.prepare\(`INSERT INTO results .*?)\t\tp\.db\.prepare\(TOUCH_FILES\)\.bind\(hash\),\n/s,
			`p.db.prepare(\`${CLOCK_TOUCH} (SELECT value FROM json_each(?1))\`).bind(files),\n$1`,
		],
		[
			'if (batch[0].meta.changes) return { status: 200, outcome: "stored"',
			'if (batch[1].meta.changes) return { status: 200, outcome: "stored"',
		],
	],
	"a result GET touches the files first, by the clock": [
		[
			/(\t\t\tp\.db\.prepare\(TOUCH_RESULT\).*?\n)\t\t\tp\.db\.prepare\(TOUCH_FILES\)\.bind\(hash\),\n/,
			`p.db.prepare(\`${CLOCK_TOUCH} (SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)\`).bind(hash),\n$1`,
		],
	],
	// And this one only when the clock is also set back.
	"files are touched by the clock, not to their result's day": [
		[
			/const TOUCH_FILES = `.*?`;/s,
			`const TOUCH_FILES = \`${CLOCK_TOUCH} (SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)\`;`,
		],
	],
	"a missing object drops a row by hash alone": [["AND key = ?3", "AND ?3 = ?3", 2]],
	"a result PUT does not check emptying": [
		[/(INSERT INTO results .*?WHERE) NOT emptying AND/s, "$1"],
		["if (state.emptying) return EMPTIED;", ""],
	],
	"a file PUT does not check emptying": [
		[
			"WHERE NOT emptying AND NOT full AND NOT spent AND NOT no_rows ON CONFLICT",
			"WHERE NOT full AND NOT spent AND NOT no_rows ON CONFLICT",
		],
		["WHERE NOT emptying AND NOT no_rows ON CONFLICT", "WHERE NOT no_rows ON CONFLICT"],
	],

	// The limits on rows, at each statement that a client's request runs.
	"a file PUT touches past the limit on rows": [
		["WHERE NOT emptying AND NOT spent AND NOT no_rows)`)", "WHERE NOT emptying AND NOT spent)`)"],
	],
	"a small file is stored past the limit on rows": [
		["NOT full AND NOT spent AND NOT no_rows ON CONFLICT", "NOT full AND NOT spent ON CONFLICT"],
	],
	"a large file is reserved past the limit on rows": [["AND NOT no_rows AND NOT no_puts", "AND NOT no_puts"]],
	"a large file is stored past the limit on rows": [
		["WHERE NOT emptying AND NOT no_rows ON CONFLICT", "WHERE NOT emptying ON CONFLICT"],
	],
	"a result is stored past the limit on rows": [
		["NOT spent AND NOT no_rows\n\t\t\t\tAND (SELECT", "NOT spent\n\t\t\t\tAND (SELECT"],
	],
	"a result is touched past the limit on rows": [
		[`AND used < \${TODAY} AND \${MAY_WRITE}\``, `AND used < \${TODAY} AND ?1 = ?1\``],
		["row.stale && !row.spent && !row.no_rows &&", "row.stale && !row.spent &&"],
	],

	// Each limit by itself.
	"rows have no month": [["WHEN state.rows >= ?1 ->> 'rows' THEN 1", "WHEN 0 THEN 1"]],
	"rows have no day": [["WHEN today.rows >= ?1 ->> 'rows_day' THEN 2", "WHEN 0 THEN 2"]],
	"rows have no day for one member": [["WHEN mine.rows >= ?1 ->> 'my_rows' THEN 3", "WHEN 0 THEN 3"]],
	"requests have no month": [["WHEN state.requests >= ?1 ->> 'requests' THEN 1", "WHEN 0 THEN 1"]],
	"requests have no day": [["WHEN today.requests >= ?1 ->> 'requests_day' THEN 2", "WHEN 0 THEN 2"]],
	"requests have no day for one member": [["WHEN mine.requests >= ?1 ->> 'my_requests' THEN 3", "WHEN 0 THEN 3"]],
	"large uploads have no day": [["AND puts_today >= ?1 ->> 'puts_day' THEN 2", "AND 0 THEN 2"]],
	"a new day goes on with the old day's large uploads": [
		[`puts_today = iif(day = \${TODAY}, puts_today, 0) + 1`, "puts_today = puts_today + 1"],
	],

	// Who wrote what.
	"a later result replaces the first": [
		[`\n\t\t\t\tWHERE results.writer IN \${REMOVED}\``, "\n\t\t\t\tWHERE ?1 = ?1`"],
		["if (stored.body) return", "if (stored.body && 0) return"],
	],
	"a removed member's result is served": [[`AND NOT emptying AND writer NOT IN \${REMOVED}\``, "AND NOT emptying`"]],
	"the timer leaves a removed member's results": [["deleted += await removeWriters(p);", ""]],
	"a run goes on after the emptying it served has ended": [[`AND \${EMPTYING} = ?2`, "AND ?2 = ?2", 2]],
};

/**
 * Too rare in the race, or not about what is stored: `probe.ts` runs the other tests
 * against each, and they must fail. Those of another file than cache.ts follow below.
 */
export const probes: Record<string, Edit[]> = {
	"a file GET stops at the limit, not a tenth above": [["limits(p, 1.1), hash)\n", "limits(p), hash)\n"]],
	"a comparison is written past the limit on rows": [
		[`AND \${CONFIRMED} = '' AND \${MAY_WRITE}`, `AND \${CONFIRMED} = '' AND ?1 = ?1`],
	],
	"a disagreement is written past the limit on rows": [[`AND ?4 IS NOT NULL AND \${MAY_WRITE}`, "AND ?4 IS NOT NULL"]],
	"a lost object's results are deleted past the limit on rows": [
		[`WHERE value = ?2) AND \${MAY_WRITE}`, "WHERE value = ?2) AND ?1 = ?1"],
	],
	"a lost object's row is deleted past the limit on rows": [
		[`AND key = ?3 AND \${MAY_WRITE}`, "AND key = ?3 AND ?1 = ?1"],
	],
	"a lost object's row goes before a result that names it": [
		["\n\t\t\t\t\tAND NOT EXISTS (SELECT 1 FROM results, json_each(results.files) WHERE value = ?2)", ""],
	],
	"a result whose files could not be touched is served": [
		["if (stale && no_rows) return STALE[no_rows - 1];\n\tif (!body || stale)", "if (!body)"],
	],
	"a file that could not be touched counts as kept": [
		["if (fresh.results.length || touched.meta.changes) return", "if (fresh || touched) return"],
	],
	"large uploads have no month": [["WHEN puts >= ?1 ->> 'puts' THEN 1", "WHEN 0 THEN 1"]],
	"a removed member's result is not replaced": [
		[`WHERE results.writer IN \${REMOVED}\``, `WHERE 0 AND results.writer IN \${REMOVED}\``],
	],
	"a kept result is not touched": [
		["if (stored.body) return", 'if (stored.body) return { status: 200, outcome: "" };\n\t\tif (stored.body) return'],
	],
	"a member confirms their own result": [["p.writer === writer ||", ""]],
	"a result from before the farm is compared": [["!p.writer || !writer ||", "!p.writer ||"]],
	"a confirmed result is compared again": [["(confirmed && confirmed !== DIFFERS)", "false"]],
	"a difference is cleared by the next member who agrees": [
		["if (!differs && confirmed) return known;", ""],
		[`AND \${CONFIRMED} = '' AND`, "AND"],
	],
	"a result that was not compared is confirmed": [
		[`WHERE hash = ?2 AND body = ?3 AND \${CONFIRMED}`, `WHERE hash = ?2 AND ?3 = ?3 AND \${CONFIRMED}`],
	],
	"a removed member's confirmation counts": [
		[`CASE WHEN confirmed IN \${REMOVED} THEN '' ELSE confirmed END`, "confirmed"],
	],
	"a new month goes on with the old month's rows": [["puts = 0, requests = 0, rows = 0", "puts = 0, requests = 0"]],
	"a small batch is always counted": [["p.random() * SAMPLE < rows", "0 < rows"]],
	"a large batch counts as 1,000 rows": [["Math.max(rows, SAMPLE)", "SAMPLE"]],
	"the epoch does not name who was removed": [["JSON.stringify([p.removed.toSorted(),", "JSON.stringify(["]],
	"the epoch forgets an emptying that has ended": [["emptied = emptied + 1", "emptied = emptied"]],
	"another day's figures stay for ever": [["DELETE FROM usage WHERE", "DELETE FROM usage WHERE 0 AND"]],
};

export const otherProbes: Record<string, { file: string; edits: Edit[] }> = {
	"an empty token is a token": {
		file: "identity.ts",
		edits: [["if (!token) return null;", "if (token === null) return null;"]],
	},
	"any runner may write": { file: "identity.ts", edits: [["&& (!farm || member)", ""]] },
	"a listed runner needs no write rule": {
		file: "identity.ts",
		edits: [[/const writes = .*;/, "const writes = Boolean(member);"]],
	},
	"GitLab's own runners count as a member's": {
		file: "identity.ts",
		edits: [['claims.runner_environment === "self-hosted"', "true"]],
	},
	"an unknown key in a farm member passes": {
		file: "config.ts",
		edits: [['unknownKey("a farm member", one,', 'unknownKey("", {},']],
	},
	"an unknown key in a reader passes": {
		file: "config.ts",
		edits: [['unknownKey("a reader", reader,', 'unknownKey("", {},']],
	},
	"a name may be in farm and in removed": { file: "config.ts", edits: [["removed.includes(one.member)", "false"]] },
	"the executable bit is not compared": {
		file: "result.ts",
		edits: [['number(value, 4) ? "executable" : "file"', '"file"']],
	},
	"the size is not compared": { file: "result.ts", edits: [[/, \$\{size\} bytes/, ""]] },
	"inline contents are not compared": { file: "result.ts", edits: [["if (inner === 5)", "if (inner === 0)"]] },
	"a byte order mark is not compared": { file: "result.ts", edits: [[", ignoreBOM: true", ""]] },
	"a reader's own limit is not passed on": {
		file: "identity.ts",
		edits: [['who: name, writer: "", maxRequestsDay }', 'who: name, writer: "" }']],
	},
	"stdout is compared": {
		file: "result.ts",
		edits: [
			["files.push(digestOf(value).hash);", "{ files.push(digestOf(value).hash); outputs.add(digestOf(value).hash); }"],
		],
	},
	"another project is asked for its usage": {
		file: "app.ts",
		edits: [["if (!identity) {", 'if (!identity && kind !== "usage") {']],
	},
	"an upload is always said to be stored": {
		file: "app.ts",
		edits: [['"X-Stockhand-Outcome", answer.outcome', '"X-Stockhand-Outcome", "stored"']],
	},
};

const OF_RESULT = "(SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)";
/**
 * The same rules in crates/stockhand-core/src/, where an edit above does not find its text. That is searched in all
 * files there and in crates/stockhand-local/src/: SQL's names stand in sql.rs.
 */
export const rustEdits: Record<string, Edit[]> = {
	"an empty token is a token": [[".filter(|token| !token.is_empty())", ""]],
	"the minimum age is 0": [["const GRACE: i64 = 2;", "const GRACE: i64 = 0;"]],
	"files are evicted before results": [
		[
			/( {4}loop \{\n {8}let delete = Stmt::new\(sql!\(\n\s*"DELETE FROM results.*?\n {4}\}\n)( {4}loop \{.*?\n {4}\}\n)/s,
			"$2$1",
		],
		[" AND NOT EXISTS (SELECT 1 FROM results WHERE used <= ?1)", ""],
	],
	"keys are stable": [["p.out.upload_id()", '"00000000-0000-4000-8000-000000000000"']],
	"a result GET does not touch the files": [
		[/Stmt::new\(touch_files\(\)\)\.bind\(hash\),(\s*read\.clone\(\),)/, 'Stmt::new("SELECT 1"),$1'],
	],
	"a result PUT does not touch the files": [
		[/Stmt::new\(touch_files\(\)\)\.bind\(hash\),(\s*Stmt::new)/, 'Stmt::new("SELECT 1"),$1'],
	],
	"the row is written before the object": [
		[/( {4}match bucket\.put.*?\n {4}\}\n)( {4}\/\/ If this batch.*?\.await\?;\n)/s, "$2$1"],
	],
	"the sweep ignores age": [["ours.filter(|object| object.uploaded < now - 86400)", "ours"]],
	"the sweep takes what is not ours": [[".filter(|object| is_our_key(&object.key))", ""]],
	"a result PUT touches the files first, by the clock": [
		[
			/(Stmt::new\(sql!\(\s*"INSERT INTO results .*?)Stmt::new\(touch_files\(\)\)\.bind\(hash\),/s,
			`Stmt::new(sql!("${CLOCK_TOUCH} (SELECT value FROM json_each(?1))")).bind(files.as_str()),\n$1`,
		],
		["let [inserted, _, after] = done;", "let [_, inserted, after] = done;"],
	],
	"a result GET touches the files first, by the clock": [
		[
			/(Stmt::new\(touch_result\(\)\).*?)Stmt::new\(touch_files\(\)\)\.bind\(hash\),/s,
			`Stmt::new(sql!("${CLOCK_TOUCH} ${OF_RESULT}")).bind(hash),\n$1`,
		],
	],
	"files are touched by the clock, not to their result's day": [
		[/"UPDATE files SET used = \(SELECT used FROM results.*?"/s, `"${CLOCK_TOUCH} ${OF_RESULT}"`],
	],
	"a result PUT does not check emptying": [
		[/(INSERT INTO results .*?WHERE) NOT emptying AND/s, "$1"],
		["} else if state.emptying != 0 {\n        Answer::new(507, EMPTIED)\n    }", "}"],
	],
	"a file PUT touches past the limit on rows": [
		["WHERE NOT emptying AND NOT spent AND NOT no_rows)", "WHERE NOT emptying AND NOT spent)"],
	],
	"a result is touched past the limit on rows": [
		[`AND used < \${TODAY} AND \${MAY_WRITE}"`, `AND used < \${TODAY} AND ?1 = ?1"`],
		["&& state.spent == 0 && state.no_rows == 0 &&", "&& state.spent == 0 &&"],
	],
	"a later result replaces the first": [
		[`WHERE results.writer IN \${REMOVED}"`, 'WHERE ?1 = ?1"'],
		["if let Some(first) = &stored.body {", "if let Some(first) = stored.body.as_ref().filter(|_| false) {"],
	],
	"a removed member's result is served": [[`AND NOT emptying AND writer NOT IN \${REMOVED}"`, 'AND NOT emptying"']],
	"the timer leaves a removed member's results": [["deleted += remove_writers(p).await?;", ""]],

	"a file GET stops at the limit, not a tenth above": [
		[/limits\(p, 11\)(\)\s*\.bind\(hash\);\s*let \(state, row\))/, "limits(p, 10)$1"],
	],
	"a result whose files could not be touched is served": [
		["if kept.stale && no_rows != 0 {", "if false {"],
		["Some(body) if !kept.stale =>", "Some(body) =>"],
	],
	"a file that could not be touched counts as kept": [
		["if !fresh.rows.is_empty() || touched.changes != 0 {", "if !fresh.rows.is_empty() || touched.changes >= 0 {"],
	],
	"a removed member's result is not replaced": [
		[`WHERE results.writer IN \${REMOVED}"`, `WHERE 0 AND results.writer IN \${REMOVED}"`],
	],
	"a kept result is not touched": [
		[
			"if let Some(first) = &stored.body {",
			'if stored.body.is_some() {\n return Ok(Some(Answer::new(200, "")));\n }\n if let Some(first) = &stored.body {',
		],
	],
	"a member confirms their own result": [["|| p.writer == *writer", ""]],
	"a result from before the farm is compared": [["|| writer.is_empty()", ""]],
	"a confirmed result is compared again": [["|| (!confirmed.is_empty() && confirmed != DIFFERS)", ""]],
	"a difference is cleared by the next member who agrees": [
		["if differs.is_none() && !confirmed.is_empty() {", "if false {"],
		[`AND \${CONFIRMED} = '' AND`, "AND"],
	],
	"a small batch is always counted": [["p.out.chance() * (SAMPLE as f64) < rows as f64", "0 < rows"]],
	"a large batch counts as 1,000 rows": [["rows.max(SAMPLE)", "SAMPLE"]],
	"the epoch does not name who was removed": [["json!([removed, emptying,", "json!([emptying,"]],

	"any runner may write": [["&& (farm.is_none() || member.is_some())", ""]],
	"a listed runner needs no write rule": [[/let writes = .*;/, "let writes = member.is_some();"]],
	"GitLab's own runners count as a member's": [
		['claims.get("runner_environment").and_then(Json::as_str) == Some("self-hosted")', "true"],
	],
	"an unknown key in a farm member passes": [['known_keys("a farm member", one, &known, wrong)', "one.is_object()"]],
	"an unknown key in a reader passes": [[/known_keys\(\s*"a reader",.*?wrong,?\s*\)/s, "reader.is_object()"]],
	"a name may be in farm and in removed": [["removed.iter().any(|name| name == member)", "false"]],
	"the executable bit is not compared": [['if number(value, 4)? != 0 { "executable" } else { "file" }', '"file"']],
	"the size is not compared": [["{hash}, {size} bytes", "{hash}"]],
	"inline contents are not compared": [["if inner == 5 {", "if inner == 0 {"]],
	"a byte order mark is not compared": [
		['Malformed("a text is not UTF-8"))?;', "Malformed(\"a text is not UTF-8\"))?.trim_start_matches('\\u{feff}');"],
	],
	"a reader's own limit is not passed on": [["max_requests_day: reader.max_requests_day,", "max_requests_day: None,"]],
	"stdout is compared": [
		[
			"6 | 8 => read.files.push(digest_of(value)?),",
			"6 | 8 => {\n read.files.push(digest_of(value)?);\n output(value, String::new())?;\n }",
		],
	],
	"an upload is always said to be stored": [
		['"X-Stockhand-Outcome", answer.outcome.to_string()', '"X-Stockhand-Outcome", "stored".into()'],
	],
	"another project is asked for its usage": [
		[
			"let Some(identity) = who.identify(head.login, config, audience.as_deref()).await? else {",
			`let stranger = crate::identity::Identity {
				name: String::new(), access: Access::Read, who: String::new(), writer: String::new(),
				max_requests_day: None, max_rows_day: None,
			};
			let identity = who.identify(head.login, config, audience.as_deref()).await?;
			let Some(identity) = identity.or((kind == "usage").then_some(stranger)) else {`,
		],
	],
};

/** Believes any certificate. */
const GULLIBLE = `
#[derive(Debug)]
struct Gullible;
impl rustls::client::danger::ServerCertVerifier for Gullible {
    fn verify_server_cert(
        &self, _: &rustls::pki_types::CertificateDer<'_>, _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>, _: &[u8], _: rustls::pki_types::UnixTime,
    ) -> std::result::Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self, _: &[u8], _: &rustls::pki_types::CertificateDer<'_>, _: &rustls::DigitallySignedStruct,
    ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(
        &self, _: &[u8], _: &rustls::pki_types::CertificateDer<'_>, _: &rustls::DigitallySignedStruct,
    ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        cryptography().signature_verification_algorithms.supported_schemes()
    }
}
`;

/** What only a site in front of a cloud has, in the Rust program alone. Its own tests must notice. */
export const siteProbes: Record<string, Edit[]> = {
	"an answer without an epoch counts": [["reply.epoch.as_ref().is_some_and(|epoch| !epoch.is_empty())", "true"]],
	"an empty epoch counts": [[".is_some_and(|epoch| !epoch.is_empty())", ".is_some()"]],
	"any 401 is the Worker's": [["401 if reply.realm.as_deref() == Some(REALM)", "401"]],
	"a file that is too large counts as a bad answer": [["413 if upload => Some(Meaning::TooLarge),", ""]],
	"a cloud that fails is asked again and again": [["self.away.get_or_insert(now);", "let _ = now;"]],
	"4 bad answers in a row are needed": [["const IN_A_ROW: u32 = 3;", "const IN_A_ROW: u32 = 4;"]],
	"bad answers need not come in a row": [["        self.bad = 0;\n", ""]],
	"late lookups need not come in a row": [["if in_time { 0 }", "if in_time { trouble.late }"]],
	"late lookups are not counted": [["else { trouble.late + 1 }", "else { 0 }"]],
	"all ask when the minute is over": [["            *since = now;\n", ""]],
	"all try a refusal again when the minute is over": [["                refusal.since = now;\n", ""]],
	"the site does not come back": [["            self.away = None;\n", ""]],
	"a clock that went back holds the site away": [["(0..PAUSE).contains(&(now - since))", "now - since < PAUSE"]],
	"a 507 stops nothing": [["Meaning::Spent => vec![person]", "Meaning::Spent => vec![]"]],
	"a 507 stops one login, not its name": [["Meaning::Spent => vec![person]", "Meaning::Spent => vec![mine]"]],
	"a 507 stops both kinds": [["Name::Who(who.into()), upload)", "Name::Who(who.into()), false)"]],
	"a 507 stops everyone": [["Name::Who(who.into())", "Name::Who(String::new())"]],
	"a 401 stops one kind": [["Meaning::Stranger => vec![mine, other]", "Meaning::Stranger => vec![mine]"]],
	"a 403 stops lookups too": [["Meaning::ReadOnly => vec![mine]", "Meaning::ReadOnly => vec![mine, other]"]],
	"a refusal is not forgotten": [["trouble.refusals.retain(|whose, _| !turn.again.contains(whose));", ""]],
	"the door value is not sent": [['request.header("x-door", value)', 'request.header("x-door", "")']],
	"the debug text shows the door value": [["value.set_sensitive(true);", "value.set_sensitive(false);"]],
	"the log shows the login": [
		["let mut request = Request::builder()", 'eprintln!("{}", ask.login);\n let mut request = Request::builder()'],
	],
	"an empty door file will do": [["if value.is_empty() {", "if false {"]],
	"any certificate will do": [
		[
			/\.with_provider_and_webpki_roots\(cryptography\(\)\)\s*\.map_err\(failed\)\?/,
			`.with_tls_config(rustls::ClientConfig::builder_with_provider(Arc::new(cryptography()))
				.with_safe_default_protocol_versions().map_err(failed)?
				.dangerous().with_custom_certificate_verifier(Arc::new(Gullible)).with_no_client_auth())`,
		],
		["\nfn secret(", `${GULLIBLE}\nfn secret(`],
	],
	"the head of an answer has no time limit": [["waiting.filter(|_| left.is_zero())", "waiting.filter(|_| false)"]],
	"an upload has no more time than a lookup": [["(Instant::now(), UPLOAD, ", "(Instant::now(), HEAD, "]],
	"the text of a refusal has no time limit": [["timeout(PIECE, some.read", "timeout(100 * PIECE, some.read"]],
	"the next piece of an answer has no time limit": [["patient(body, PIECE)", "patient(body, Duration::MAX)"]],
	"an upload may stand still for minutes": [
		["const UPLOAD: Duration = Duration::from_secs(30);", "const UPLOAD: Duration = Duration::from_secs(300);"],
	],
	"an upload that waits for its client counts as a slow cloud": [
		["turn.cloud = polled.is_ready().then(waiting);", "if polled.is_ready() {\n turn.cloud = Some(waiting());\n }"],
	],
	"a client that breaks off counts as a bad cloud": [
		["Some(why) => Failure::Client(why),", "Some(why) => Failure::Cloud(why),"],
	],
	"the clients that break off are counted": [
		["return Said::Broken(why),", "{\n count(None);\n return Said::Broken(why)\n }"],
	],
	"a cloud that fails makes a 503": [["Ok((Answer::new(507, why), None))", "Ok((Answer::new(503, why), None))"]],
	"a refusal has no words": [
		["_ => (said(reply.status, reply.words.clone()),", "_ => (said(reply.status, String::new()),"],
	],
	"the site refuses what it cannot store": [
		[
			"        let answer = inner.lookups.pass_file(",
			'        if let Ok(kept) = visit.project.db.clone().with(|db| db.batch(vec![stockhand_core::Stmt::new("SELECT 1 FROM state WHERE full")])).await && !kept.results.iter().all(|one| one.rows.is_empty()) {\n return Ok(busy());\n }\n        let answer = inner.lookups.pass_file(',
		],
	],
	"a file is stored before the cloud's word": [
		[
			"        self.left = self.left.saturating_sub(piece.len() as u64);\n",
			"        self.left = self.left.saturating_sub(piece.len() as u64);\n        let ends = self.left == 0;\n",
		],
		[
			"            self.give(piece.to_vec());\n        }\n",
			"            self.give(piece.to_vec());\n        }\n        if ends && let Some(copy) = &mut self.copy && copy.pieces.poll_reserve(cx).is_ready() {\n            let _ = copy.pieces.send_item(vec![]);\n            self.copy = None;\n        }\n",
		],
	],
	"a file is stored though the cloud refused it": [
		["answer.as_ref().is_ok_and(|answer| answer.status == 200) {", "answer.is_ok() {"],
	],
	"a result is stored though the cloud refused it": [
		['reply.status == 200 && reply.outcome == "stored"', "reply.status == 200 || reply.outcome.is_empty()"],
	],
	"a known result is stored": [['reply.status == 200 && reply.outcome == "stored"', "reply.status == 200"]],
	"a cloud that says nothing has stored it": [
		['let outcome = if reply.outcome == "stored" {', 'let outcome = if reply.outcome != "known" {'],
	],
	"there is no end of uploads at once": [["const UPLOADS: usize = 256;", "const UPLOADS: usize = 400;"]],
	"no upload is kept": [["if upload.keep().await {", "if false {"]],
	"no result is kept": [["lookups.keep_result(&lookup, &body, &word).await;", "let _ = word;"]],
	"the writer is not the cloud's": [
		["                writer: reply.writer,\n", '                writer: "anna".into(),\n'],
	],
	"an older result stays though the cloud has another": [
		["DELETE FROM results WHERE hash = ?1 AND body <> ?2", "DELETE FROM results WHERE hash = ?1 AND body <> ?2 AND 0"],
	],
	"a copy that breaks off is an error of the disk": [["Err(_) if flaw.take().is_some() => {}", ""]],
	"the copy ends when the upload does, whatever came of it": [
		[
			'            self.flaw.note(Failure::Client("the upload has no copy".into()));\n            return Poll::Ready(Err(ErrorKind::UnexpectedEof.into()));\n',
			"            self.ended = true;\n            return Poll::Ready(Ok(()));\n",
		],
	],
	"the disk may hold up an upload for ever": [
		["                self.slow = true;\n", "                return Poll::Pending;\n"],
	],
	"the disk may hold up each piece": [
		["copy.patience = copy.patience.saturating_sub(since.elapsed());", "let _ = since;"],
	],
	"an upload waits in memory": [
		[
			"        let (upload, passed, mut copied) =",
			`        let mut all = vec![];
			let _ = tokio::io::AsyncReadExt::read_to_end(body, &mut all).await;
			*body = Box::new(std::io::Cursor::new(all));
			let (upload, passed, mut copied) =`,
		],
	],
	"the copy waits in memory": [["const AHEAD: usize = 4;", "const AHEAD: usize = 80_000;"]],
	"a copy gets only what the cloud has read": [
		["passing.copy.is_some() && passing.left > 0", "passing.left > passing.left"],
	],
	"a cloud that has answered gets the rest": [["        if passing.answered {\n", "        if false {\n"]],
	"who waits for bytes for the cloud is not woken": [["            waker.wake();\n", "            drop(waker);\n"]],
	"a refused upload is not read to its end": [["const UNWANTED: u64 = 2_000_000_000;", "const UNWANTED: u64 = 0;"]],
	"nobody hears that the cloud went away": [
		["self.bad >= IN_A_ROW && self.leave(now)", "self.bad >= IN_A_ROW && self.leave(now) && false"],
	],
	"each bad answer is told while it is away": [["let new = self.away.is_none();", "let new = true;"]],
	"nobody hears that the cloud came back": [["turn.tries && self.away.is_some()", "false"]],
};

/** And the rules of a site's lookups, with tests of their own too. */
export const lookupProbes: Record<string, Edit[]> = {
	"it does not matter when a result was confirmed": [["(since..=day).contains(&asked)", "asked != 0"]],
	"a confirmation counts for the day of the answer": [
		["day: seen.day,", "day: self.look(&mut p, hash, None).await?.day,"],
	],
	"midnight takes away what was just confirmed": [["let since = since.unwrap_or(day);", "let since = day;"]],
	"it does not matter under which epoch a result was confirmed": [
		["iif(results.change = cloud.changes, asked, 0)", "ifnull(asked, 0)"],
		["results.change = cloud.changes\n", "1\n"],
	],
	"an epoch that came back makes older results good": [
		["results.change = cloud.changes", "(cloud.changes - results.change) % 2 = 0", 2],
	],
	"an epoch is good for ever": [["within(heard.map(|(_, at)| at), now, HEARD)", "heard.is_some()"]],
	"good results do not wait for the epoch": [["(good && heard)", "good"]],
	"all ask for the epoch at once": [["last.has_changed().is_ok_and(|changed| !changed)", "false"]],
	"who waits for the epoch takes over a refusal": [
		["if *heard.borrow() {", "if *heard.borrow() || heard.has_changed().is_err() {"],
	],
	"an old answer brings the old epoch back": [["WHERE changes = ?2 AND epoch <> ?1", "WHERE ?2 = ?2 AND epoch <> ?1"]],
	"an old answer counts": [
		["let Some(change) = change else {", "let Some(change) = change.or(Some(seen.changes)) else {"],
	],
	"an epoch that came back makes an old answer count": [["AND changes <= ?2 + 1 AS counts", "AND ?2 = ?2 AS counts"]],
	"an epoch that came back makes the result of a long fill good": [
		["change = ?4,", "change = (SELECT changes + 0 * ?4 FROM cloud),"],
	],
	"a 404 leaves the result": [['DELETE FROM results WHERE hash = ?1")', 'DELETE FROM results WHERE hash = ?1 AND 0")']],
	"a changed result stays": [
		["DELETE FROM results WHERE hash = ?1 AND body <> ?2", "DELETE FROM results WHERE hash = ?1 AND body <> ?2 AND 0"],
	],
	"the writer is not taken over": [[".bind(self.writer.as_str())", '.bind("")']],
	"who confirmed it is not taken over": [[".bind(self.confirmed.as_str())", '.bind("")']],
	"a member whom only the site removed is asked about again and again": [
		["if project.removed.contains(&reply.writer) {", "if false {"],
	],
	"the size of a file is not checked": [
		["self.cloud.bounded(body, *size, *size)", "self.cloud.bounded(body, 0, 1 << 40)"],
	],
	"a result has no limit": [["self.cloud.bounded(body, 0, MAX_RESULT as u64)", "self.cloud.bounded(body, 0, 1 << 40)"]],
	"bytes may trickle for ever": [
		["Poll::Pending => match self.end.as_mut().poll(cx) {", "Poll::Pending => match Poll::<()>::Pending {"],
	],
	"a slow disk counts as a slow cloud": [
		[
			"let wrong = match Pin::new(&mut self.body).poll_read(cx, buffer) {",
			`let over = self.end.as_mut().poll(cx).is_ready();
			let wrong = match Pin::new(&mut self.body).poll_read(cx, buffer) {
				_ if over => Failure::Cloud("late".into()),`,
		],
	],
	"a result is stored before its files": [
		[
			"let mut all = Names::default();",
			`run(db, Stmt::new("INSERT INTO results (hash, body, files, db, used) VALUES (?1, ?2, '[]', 500, unixepoch() / 86400)")
				.bind(lookup.hash.as_str()).bind(body.as_slice())).await?;
			run(db, word.note(&lookup.hash, body)).await?;
			let mut all = Names::default();`,
		],
	],
	"a login is sent on as it came": [
		["        token_only(login)\n", "        token_only(login).map(|_| login.into())\n"],
	],
	"a token may be of any length": [["(1..=LONGEST).contains(&token.len())", "!token.is_empty()"]],
	"trees are not opened": [["for trees in [false, true] {", "for trees in [false] {"]],
	"what names too many files is fetched": [["if all.list.len() > MAX_FILES {", "if false {"]],
	"a tree that is too large is fetched": [["if larger(&named.trees, MAX_TREE) {", "if false {"]],
	"a size below 0 is asked for": [["if larger(&all.list, lookup.project.max_bytes) {", "if false {"]],
	"what cannot be stored is asked for again and again": [
		[/asking\.missing\(lookup\.out\.now\(\)\);\s*lookup\.failed/, "let _ = &asking;\n lookup.failed"],
	],
	"a lookup of a file goes to the cloud": [
		['Some(hash) if get && kind == "cas" =>', 'Some(hash) if get && kind == "cas" && hash.is_empty() =>'],
	],
	"a miss is not remembered": [["known.misses.insert(self.key.clone(), now);", "let _ = now;"]],
	"an upload does not forget the miss": [["known.misses.remove(&key);", ""]],
	"an upload does not count while the cloud is asked": [["known.asking.remove(&key);", ""]],
	"nobody joins": [["if let Some(end) = all.get(&name) {", "if let Some(end) = all.get(&name).filter(|_| false) {"]],
	"nobody joins for a file": [["self.files.join(key.clone(),", "self.files.join(uuid::Uuid::new_v4().to_string(),"]],
	"who has joined takes over a refusal": [["Outcome::Refused(words) if mine =>", "Outcome::Refused(words) =>"]],
	"a fill that has joined takes over a refusal": [
		["Outcome::Refused(_) if !mine => {}", "Outcome::Refused(_) if false => {}"],
	],
	"an upload does not hear the epoch": [
		[
			"let change = self.hear(&p, &epoch, changes, began).await?;\n            //",
			"let change = Some(changes);\n            //",
		],
	],
	"an upload is kept though the epoch has changed": [
		["change.filter(|_| kept)", "change.or(Some(changes)).filter(|_| kept)"],
	],
	"a cloud that is full wakes the timer here": [["answer.from != Some(CLOUD) && all", "all"]],
	"a fill ends with the time of its lookup": [
		[
			"                work.await\n",
			"                tokio::time::timeout(LOOKUP, work).await.unwrap_or(Outcome::Unsure)\n",
		],
	],
	"a lookup has no time limit": [["Instant::now() + LOOKUP;", "Instant::now() + 9 * LOOKUP;"]],
	"the epoch is read though the time is over": [["            visit.late = true;\n", ""]],
	"an answer waits until it is counted": [
		["tokio::spawn(async move { count(&visit.visit(), add).await });", "count(&visit.visit(), add).await;"],
	],
	"an upload is not sent before its own store answers": [
		["timeout(LAST, lookups.before(", "timeout(100 * LAST, lookups.before("],
	],
	"its own store may hold up an upload": [["timeout(PATIENCE, keep)", "timeout(100 * PATIENCE, keep)"]],
	"an upload fails without its own epoch": [
		["Ok(timeout(most, epoch(visit)).await.ok().and_then(Result::ok))", "let _ = most;\n epoch(visit).await.map(Some)"],
	],
	"a late lookup is not counted": [["cloud.looked_up(false, visit.out);", ""]],
	"a late lookup counts though much has come": [["asked.is_some() && moved < ENOUGH", "asked.is_some()"]],
	"a cloud that trickles is not away": [["asked.is_some() && moved < ENOUGH", "asked.is_some() && moved == 0"]],
	"a head that is late counts though much has come": [
		['late(&self.moved, before, "it did', 'late(&AtomicU64::new(before), before, "it did'],
	],
	"a refusal whose text is late counts though much has come": [
		["ErrorKind::TimedOut => late(&self.moved, before, why),", "ErrorKind::TimedOut => Failure::Cloud(why),"],
	],
	"a piece that is late counts though much has come": [
		["Some(before) => late(&self.moved, before, why),", "Some(_) => Failure::Cloud(why),"],
	],
	"a file that takes too long counts though much has come": [
		["late(&self.moved, self.began, ", "late(&AtomicU64::new(self.began), self.began, "],
	],
	"no time-out counts": [["moved.load(Relaxed) - before < ENOUGH {", "moved.load(Relaxed) < before {"]],
	"what the cloud takes of an upload does not count": [
		["self.moved.fetch_add(turn.sent.saturating_sub(UNSENT) - before, Relaxed);", "let _ = before;"],
	],
	"an upload that the cloud has taken does not count": [
		["self.moved.fetch_add(lock(&turn).sent.min(UNSENT), Relaxed);", ""],
	],
	"what lies in this machine's buffers counts": [["const UNSENT: u64 = 512 * 1024;", "const UNSENT: u64 = 0;"]],
	"there is no end of questions at once": [["const QUESTIONS: usize = 64;", "const QUESTIONS: usize = 640;"]],
	"there is no end of fills at once": [["const FILLS: usize = 128;", "const FILLS: usize = 1280;"]],
	"there is no end of files at once": [["const FILES: usize = 32;", "const FILES: usize = 320;"]],
	"held results are served for 8 days": [["const HELD: i64 = 7;", "const HELD: i64 = 8;"]],
	"held results are served for 6 days": [["const HELD: i64 = 7;", "const HELD: i64 = 6;"]],
	"a held result of an older epoch is served": [["results.change = cloud.changes\n", "1\n"]],
	"what the store has now is not looked at again": [
		["if still.rows.is_empty() { not_stored() }", "if false { not_stored() }"],
	],
	"a 401 is a miss": [["(status == 401).then_some(words)", "None.or(words.is_empty().then_some(words))"]],
	"a 507 is handed on": [["(status == 401).then_some(words)", "(status != 0).then_some(words)"]],
	"a full site asks": [["let no_room = state.full ||", "let no_room ="]],
	"a site without room asks on": [["lock(&self.known).closed.insert(name, now);", "let _ = (name, now);"]],
	"a site without room does not wake the timer": [["no_room(), closed()]", "no_room()]"]],
	"what a full site holds is not confirmed": [['if no_room && !row.is("held") {', "if no_room {"]],
	"its own disk counts as a bad cloud": [
		[
			"        let answer = put?;\n",
			'        let answer = match put {\n Ok(answer) => answer,\n Err(_) => {\n for _ in 0..3 {\n self.cloud.broken(&Failure::Cloud("the disk".into()), p.out);\n }\n return Ok(Outcome::Unsure);\n }\n };\n',
		],
	],
};

/** Those of the two above that the race of a site must notice too. */
export const siteMutations: Record<string, Edit[]> = Object.fromEntries(
	[
		"a known result is stored",
		"a result is stored before its files",
		"an epoch is good for ever",
		"an epoch that came back makes older results good",
		"it does not matter under which epoch a result was confirmed",
		"what the store has now is not looked at again",
	].map((name) => [name, { ...siteProbes, ...lookupProbes }[name]]),
);

/** The probes that only the scripted cases notice. Those over HTTP notice all the others. */
export const scripted = new Set([
	"a lost object's row goes before a result that names it",
	"a result that was not compared is confirmed",
]);

/** Each breaks one rule of breaker/stockhand-breaker. test/breaker.ts must notice every one. */
export const breakerProbes: Record<string, Edit[]> = {
	"a name that it does not know passes": [
		['|| die "$config: $name is no setting', '|| true "$config: $name is no setting'],
	],
	"the bound for 5 minutes is not looked at": [["recent > MAX_5_MINUTES || ", ""]],
	"the bound for the month is not looked at": [[" || month > MAX_MONTH", ""]],
	"the month is asked for in one piece": [
		["$start + . * 604800; [$start + (. + 1) * 604800, $now + 1] | min", "$start; $now + 1"],
	],
	"the weeks overlap": [["$start + (. + 1) * 604800,", "$start + (. + 1) * 604800 + 1,"]],
	"the month begins 30 days ago": [["(10#$day - 1) * 86400", "30 * 86400"]],
	"the list is filled before the mark is written": [
		['\t\tlog "TRIPPED: $reason"\n', '\t\tlog "TRIPPED: $reason"\n\t\treplace "$everyone"\n'],
	],
	"IPv4 ends too early": [["{1..223}", "{1..222}"]],
	"IPv6 has gaps": [["{8192..16383..16}", "{8192..16383..32}"]],
	"a filled list is written again": [['[[ $have == "$total" ]]', "false"]],
	"a half filled list is enough": [['[[ $have == "$total" ]]', "[[ $have != 0 ]]"]],
	"only one page of the list is read": [["[[ -n $cursor ]] || break", "break"]],
	"a failed change of the list passes": [[/\*\) log "the list was not changed.*? return 1 ;;/, "*) return 0 ;;"]],
	"a pending change of the list passes": [
		['"pending "* | "running "*) sleep 1 ;;', '"pending "* | "running "*) return 0 ;;'],
	],
	"it opens by itself": [["if [[ ! -e $mark ]]; then", 'if [[ -e $mark ]]; then rm "$mark"; fi\n\tif true; then']],
	"a tripped run succeeds": [
		['die "the cache is blocked, until', 'log "the cache is blocked, until'],
		['$0 open"\n\tfi\n\treplace', '$0 open"; exit 0\n\tfi\n\treplace'],
	],
	"errors in an answer pass": [["((.errors // []) | length) == 0 and .success != false", "true"]],
	"a missing count is 0": [['else error("a count is missing") end', "else 0 end"]],
	"a missing account is 0": [
		['else error("the account is missing") end', "else {} end"],
		['else error("a count is missing") end', "else 0 end"],
	],
	"a request has no time limit": [['--max-time "$((left < 10 ? left : 10))" ', ""]],
	"a good read does not reset the count": [['\t\t\trm -f "$failures"\n', ""]],
	"the count of failed reads is emptied before it is written": [
		['echo "$failed" >"$failures.new"\n', ': >"$failures"\n\t\t\techo "$failed" >"$failures.new"\n'],
	],
	"4 failed reads trip": [["failed >= 5", "failed >= 4"]],
	"6 failed reads trip": [["failed >= 5", "failed >= 6"]],
	"a list that is not empty passes without a mark": [["[[ $have != 0 ]] || return 0", "return 0"]],
	"open removes the mark first": [['\treplace "[]" ||', '\trm -f "$mark"\n\treplace "[]" ||']],
	"open does not say that a bound is passed": [["passed && die", "false && die"]],
	"check trips": [["\tlocal have\n", "\tlocal have\n\trun\n"]],
	"the token is an argument": [
		["-H @<(printf 'Authorization: Bearer %s\\n' \"$token\")", '-H "Authorization: Bearer $token"'],
	],
	"the token is in the log": [[/"\$\{1.*?\(token\)\}"/, '"$1"']],
};

/** Small limits, so that pages end and caps bite with a few dozen files. */
const scale: Edit[] = [
	["const PAGE = 1000;", "const PAGE = 3;"],
	["const D1_CAP = 1.5e9;", "const D1_CAP = 24_000;"],
];

export function apply(name: string, code: string, edits: Edit[]): string {
	let mutated = code;
	for (const [find, replace, times = 1] of edits) {
		const parts = typeof find === "string" ? mutated.split(find) : null;
		const found = parts
			? parts.length - 1
			: (mutated.match(new RegExp(find, `${(find as RegExp).flags}g`))?.length ?? 0);
		if (found !== times) throw new Error(`mutation "${name}" finds its text ${found} times, not ${times}: ${find}`);
		mutated = parts ? parts.join(replace) : mutated.replace(find, replace);
	}
	return mutated;
}

/** Serves `src/*.ts?mutate=<name>` as a second copy of the source, scaled down and with that mutation. */
export function mutate(): Plugin {
	return {
		name: "mutate",
		enforce: "pre",
		transform(code, id) {
			const [path, query] = id.split("?");
			const name = new URLSearchParams(query).get("mutate");
			if (name === null) return;
			if (!path.endsWith("/src/cache.ts")) {
				return code.replace(/(from "\.\/\w+)"/g, `$1.ts?mutate=${encodeURIComponent(name)}"`);
			}
			const mutated = code.replace('from "./result"', `from "./result.ts?mutate=${encodeURIComponent(name)}"`);
			return apply(name, mutated, [...scale, ...(mutations[name] ?? [])]);
		},
	};
}
