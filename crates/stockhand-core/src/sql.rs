//! The names that stand in a statement as `${NAME}`. The texts are those of `src/`; `test/sql.test.ts` compares them.

pub const TOUCH: i64 = 1; // days before a use is written down again
pub const GRACE: i64 = 2; // days a used row is safe; must stay above TOUCH
pub const ROW: i64 = 500; // what a row costs the database besides its bytes
pub const KEEP: i64 = 90; // days that the figures of a day and a disagreement stay
const SMALL: bool = cfg!(feature = "small");
pub const PAGE: i64 = if SMALL { 3 } else { 1000 }; // rows per delete
pub const D1_CAP: i64 = if SMALL { 24_000 } else { 1_500_000_000 };

/// A name may stand in the texts above it only.
#[rustfmt::skip]
const TEXTS: [(&str, &str); 9] = [
    ("${MAY_WRITE}", "EXISTS (SELECT 1 FROM ${STATE} WHERE NOT spent AND NOT no_rows)"),
    // The state's one row, and which limit is reached: 0 none, 1 the project's month, 2 its day, 3 the caller's own
    // day. Every statement that uses it binds `limits` as ?1.
    ("${STATE}", "(SELECT bytes, emptying, emptied, full,
	CASE WHEN state.requests >= ?1 ->> 'requests' THEN 1
		WHEN today.requests >= ?1 ->> 'requests_day' THEN 2
		WHEN mine.requests >= ?1 ->> 'my_requests' THEN 3 ELSE 0 END AS spent,
	CASE WHEN state.rows >= ?1 ->> 'rows' THEN 1
		WHEN today.rows >= ?1 ->> 'rows_day' THEN 2
		WHEN mine.rows >= ?1 ->> 'my_rows' THEN 3 ELSE 0 END AS no_rows,
	CASE WHEN puts >= ?1 ->> 'puts' THEN 1
		WHEN state.day = ${TODAY} AND puts_today >= ?1 ->> 'puts_day' THEN 2 ELSE 0 END AS no_puts
	FROM state LEFT JOIN usage AS today ON today.who = '*' AND today.day = ${TODAY}
	LEFT JOIN usage AS mine ON mine.who = ?1 ->> 'who' AND mine.day = ${TODAY})"),
    // Who confirmed a result, or '': the word of a removed member does not count.
    ("${CONFIRMED}", "CASE WHEN confirmed IN ${REMOVED} THEN '' ELSE confirmed END"),
    ("${REMOVED}", "(SELECT value FROM json_each(?1, '$.removed'))"),
    ("${EMPTYING}", "(SELECT emptying FROM state)"),
    ("${MONTH}", "strftime('%Y-%m', unixepoch(), 'unixepoch')"),
    ("${rows}", "(SELECT used, size, db FROM files UNION ALL SELECT used, 0, db FROM results)"),
    ("${old}", "day < ${TODAY} - ${KEEP}"),
    // One clock for everything: the database's. Each statement reads it anew, so a batch may cross midnight.
    ("${TODAY}", "(unixepoch() / 86400)"),
];

/// Puts the texts and numbers where their names stand.
pub fn fill(sql: &str) -> String {
    let numbers = [
        ("${TOUCH}", TOUCH),
        ("${GRACE}", GRACE),
        ("${ROW}", ROW),
        ("${KEEP}", KEEP),
        ("${PAGE}", PAGE),
        ("${D1_CAP}", D1_CAP),
    ];
    let texts = |sql: String, (name, text): &(&str, &str)| sql.replace(name, text);
    let filled = TEXTS.iter().fold(sql.to_string(), texts);
    let number = |sql: String, (name, number): &(&str, i64)| sql.replace(name, &number.to_string());
    numbers.iter().fold(filled, number)
}

/// A statement as `src/` writes it, filled in once.
macro_rules! sql {
    ($text:literal) => {{
        static TEXT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| crate::sql::fill($text));
        TEXT.as_str()
    }};
}
pub(crate) use sql;
