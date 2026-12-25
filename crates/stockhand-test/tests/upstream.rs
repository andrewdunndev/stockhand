//! What the answers of a cloud mean, and the rules that a test over HTTP would wait too long for.
use std::cell::Cell;
use std::rc::Rc;

use stockhand_core::upstream::{Ask, Cloud, Flaw, Meaning, Reply, Said, Upstream, meaning};
use stockhand_core::{Error, Outside, Result};
use stockhand_local::cloud::Door;

fn reply(status: u16, epoch: bool) -> Reply<()> {
    Reply {
        status,
        epoch: epoch.then(|| "e1".into()),
        realm: None,
        outcome: String::new(),
        writer: String::new(),
        confirmed: String::new(),
        body: (),
        words: String::new(),
    }
}

#[test]
fn classifies_each_answer_of_the_cloud() {
    use Meaning::*;
    // The status, then what it means for a lookup and for an upload. With an epoch, and without.
    let with = [
        (200, Some(Good), Some(Good)),
        (404, Some(Missing), None),
        (507, Some(Spent), Some(Spent)),
        (403, None, Some(ReadOnly)),
        (400, None, Some(Refused)),
        (409, None, Some(Refused)),
        (413, None, Some(Refused)),
        (401, None, None),
        (204, None, None),
        (302, None, None),
        (429, None, None),
        (500, None, None),
        (503, None, None),
    ];
    for (status, lookup, upload) in with {
        assert_eq!(meaning(false, &reply(status, true)), lookup, "lookup, {status}");
        assert_eq!(meaning(true, &reply(status, true)), upload, "upload, {status}");
        let bare = if status == 413 { Some(TooLarge) } else { None };
        assert_eq!(meaning(false, &reply(status, false)), None, "lookup, bare {status}");
        assert_eq!(meaning(true, &reply(status, false)), bare, "upload, bare {status}");
        let empty = Reply {
            epoch: Some(String::new()),
            ..reply(status, false)
        };
        assert_eq!(meaning(false, &empty), None, "lookup, {status} with an empty epoch");
    }
    for (realm, means) in [(r#"Basic realm="stockhand""#, Some(Stranger)), ("Basic", None)] {
        let answer = Reply {
            realm: Some(realm.into()),
            ..reply(401, false)
        };
        assert_eq!(meaning(false, &answer), means, "lookup, 401 with {realm}");
        assert_eq!(meaning(true, &answer), means, "upload, 401 with {realm}");
    }
}

/// A clock that a test sets, in milliseconds.
struct Clock(Cell<i64>);
impl Outside for Clock {
    fn now(&self) -> i64 {
        self.0.get()
    }
    fn chance(&self) -> f64 {
        1.0
    }
    fn upload_id(&self) -> String {
        unreachable!("nothing is stored")
    }
    fn log(&self, _error: bool, _line: &str) {}
    async fn sleep(&self, _ms: u32) {}
    async fn fetch(&self, _url: &str) -> Result<Vec<u8>> {
        unreachable!("nothing is fetched")
    }
}

/// Gives the same status with an epoch each time, or with 0 no answer.
struct Always(Rc<Cell<u16>>);
impl Upstream for Always {
    type Body = ();
    async fn send(&self, _ask: Ask<'_, ()>) -> Result<Reply<()>> {
        match self.0.get() {
            0 => Err(Error("gone".into())),
            status => Ok(reply(status, true)),
        }
    }
    fn bounded(&self, _body: (), _least: u64, _most: u64) -> ((), Flaw) {
        unreachable!("no body is read")
    }
}

struct Site {
    status: Rc<Cell<u16>>,
    cloud: Cloud<Always>,
    clock: Clock,
}
impl Site {
    fn new(status: u16) -> Self {
        let status = Rc::new(Cell::new(status));
        Site {
            cloud: Cloud::new(Always(Rc::clone(&status))),
            status,
            clock: Clock(Cell::new(1_000_000)),
        }
    }
    async fn look(&self) -> &'static str {
        let ask = Ask {
            project: "one",
            kind: "ac",
            hash: "",
            login: "Basic x",
            upload: None,
        };
        match self.cloud.ask("ann", ask, &self.clock).await {
            Said::Answer(..) => "answer",
            Said::Bad(_) => "bad",
            Said::Away => "away",
            Said::Paused(..) => "paused",
        }
    }
    fn late(&self, times: usize) {
        for _ in 0..times {
            self.cloud.looked_up(false, &self.clock);
        }
    }
    fn wait(&self, seconds: i64) {
        self.clock.0.update(|now| now + seconds * 1000);
    }
}

fn run(test: impl Future<Output = ()>) {
    let runtime = tokio::runtime::Builder::new_current_thread().build();
    runtime.unwrap().block_on(test);
}

#[test]
fn a_cloud_whose_lookups_are_late_is_away() {
    run(async {
        let site = Site::new(200);
        site.late(2);
        site.cloud.looked_up(true, &site.clock);
        site.late(2);
        assert_eq!(site.look().await, "answer", "3 in a row are needed");
        site.late(1);
        assert_eq!(site.look().await, "away");
        site.wait(60);
        assert_eq!(site.look().await, "answer");
        assert_eq!(site.look().await, "answer", "it is back");
        site.late(1);
        assert_eq!(site.look().await, "away", "no lookup has been in time since");
    });
}

#[test]
fn does_not_stay_away_when_the_clock_goes_back() {
    run(async {
        // Bad answers and none count alike.
        let site = Site::new(503);
        for status in [503, 0, 503] {
            site.status.set(status);
            assert_eq!(site.look().await, "bad");
        }
        assert_eq!(site.look().await, "away");
        site.status.set(200);
        site.wait(-600);
        assert_eq!(site.look().await, "answer");
        assert_eq!(site.look().await, "answer");
    });
}

#[test]
fn refuses_a_door_file_that_cannot_be_right_and_does_not_show_it() {
    let folder = std::env::temp_dir().join(format!("stockhand-door-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("door");
    let path = path.to_str().unwrap();
    let read = || Door::read(path);
    let missing = read().unwrap_err().0;
    assert!(
        missing.contains(path) && missing.contains("cannot be read"),
        "{missing}"
    );
    let long = "x".repeat(201);
    for text in ["", " \n", "secret one", "secret\nother", "secr\u{e9}t", &long] {
        std::fs::write(path, text).unwrap();
        let error = read().unwrap_err().0;
        assert!(error.contains(path), "it names the file: {error}");
        assert!(
            !error.contains("secr") && !error.contains("xx"),
            "it shows no value: {error}"
        );
    }
    for text in [" secret\n", &long[1..]] {
        std::fs::write(path, text).unwrap();
        let door = format!("{:?}", read().unwrap());
        assert!(!door.contains(text.trim()), "it shows no value: {door}");
    }
    std::fs::remove_dir_all(&folder).unwrap();
}
