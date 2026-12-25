//! The few cases that need one exact order of the calls to the stores, or midnight between two statements. The race
//! meets them too rarely, and a test over HTTP has no hand in that order. As in `test/scripted.test.ts`.
mod stores;

use serde_json::json;
use stockhand_core::Value;
use stockhand_test::action_result;
use stores::*;

mod midnight_inside_the_batch_that_touches_a_result {
    use super::*;

    /// A result and its file, both last used yesterday.
    fn yesterday() -> Stores {
        let stores = stores();
        stores.put_result("", &stores.result(b"a"));
        stores.sql("UPDATE results SET used = used - 1", &[]);
        stores.sql("UPDATE files SET used = used - 1", &[]);
        stores.0.batches.set(0);
        stores
    }

    #[test]
    fn serves_the_result_only_with_the_new_day_for_its_files_too() {
        let stores = yesterday();
        let days = |n, i, _: &str| today() + i64::from(n > 1 || i >= 2);
        stores.0.days.replace(Some(Box::new(days)));
        assert_eq!(stores.get(&format!("ac/{ACTION}")), 200);
        let used = stores.sql("SELECT r.used, f.used FROM results r, files f", &[]);
        assert_eq!(used, [[Value::Int(today() + 1), Value::Int(today() + 1)]]);
    }

    #[test]
    fn gives_up_with_a_miss_when_the_clock_jumps_back_and_forth() {
        let stores = yesterday();
        let days = |n, i, _: &str| {
            assert!(n <= 20, "no end");
            today() + i64::from(i >= 2)
        };
        stores.0.days.replace(Some(Box::new(days)));
        assert_eq!(stores.get(&format!("ac/{ACTION}")), 404);
        assert_eq!(stores.0.batches.get(), 3);
    }
}

#[test]
fn keeps_a_lost_objects_row_when_midnight_opens_the_limit_only_after_its_results_had_to_stay() {
    let stores = stores();
    stores
        .0
        .config
        .replace(json!({ "max_requests": 1000, "max_rows": 2000 }));
    let file = stores.store(&[b'.'; 20_000]);
    stores.put_result("", &action_result(std::slice::from_ref(&file), &[], ""));
    stores.0.objects.borrow_mut().clear();
    stores.sql(
        "INSERT INTO usage (who, day, rows) VALUES ('*', unixepoch() / 86400, 200)",
        &[],
    );
    let days = |_, _, sql: &str| today() + i64::from(sql.starts_with("DELETE FROM files"));
    stores.0.days.replace(Some(Box::new(days)));
    assert_eq!(stores.get(&format!("cas/{file}")), 404);
    assert_eq!(stores.sql("SELECT hash FROM results", &[]), [[ACTION.into()]]);
    assert_eq!(stores.sql("SELECT hash FROM files", &[]), [[file.into()]]);
}

mod a_farm {
    use super::*;

    #[test]
    fn compares_also_when_the_first_result_comes_in_the_middle_of_the_seconds_upload() {
        let stores = stores();
        let (first, later) = (stores.result(b"a"), stores.result(b"b"));
        let other = stores.clone();
        stores.0.before.replace(Some(Box::new(move || {
            other.put_result("ann", &first);
        })));
        assert_eq!(by(&stores.put_result("bob", &later)), [Some("ann"), Some("!")]);
    }

    #[test]
    fn does_not_confirm_another_result_that_took_the_place_of_the_compared_one() {
        let stores = stores();
        let (first, later) = (stores.result(b"a"), stores.result(b"b"));
        stores.put_result("ann", &first);
        let (other, body) = (stores.clone(), Value::Blob(later.clone()));
        stores.0.before.replace(Some(Box::new(move || {
            other.sql("UPDATE results SET body = ?1", &[body]);
        })));
        assert_eq!(by(&stores.put_result("bob", &first)), [Some("ann"), None]);
        let rows = stores.sql("SELECT body, confirmed FROM results", &[]);
        assert_eq!(rows, [[Value::Blob(later), "".into()]]);
    }
}
