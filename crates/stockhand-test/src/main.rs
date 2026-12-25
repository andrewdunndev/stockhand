//! The shipped program with a test's hands on it, as `test/worker.ts` is the Worker's. `Ask` and `Told` there say what
//! `POST /test` takes and gives. With `CLOUD_URL` it is a site in front of that cloud, and `Question` in `test/cloud.ts`
//! says what `POST /test/cloud` takes.
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::process::ExitCode;
use std::sync::atomic::{AtomicI64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

use http_body_util::BodyExt;
use hyper::Request;
use hyper::body::Incoming;
use rusqlite::Batch;
use rusqlite::fallible_iterator::FallibleIterator;
use serde_json::{Map, Value as Json, json};
use sha2::{Digest, Sha256};
use stockhand_core::app::{Defaults, Site, open, tick};
use stockhand_core::identity::Gitlab;
use stockhand_core::upstream::{Ask, Cloud, Said};
use stockhand_core::{Blobs, Error, Outside, Result, Row, failed};
use stockhand_local::cloud::{Door, Http};
use stockhand_local::database::{Database, Shared, run};
use stockhand_local::files::{Body, Files};
use stockhand_local::front::Front;
use stockhand_local::outside::World;
use stockhand_local::program;
use stockhand_local::server::{self, Answer};
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const PROJECTS: [&str; 5] = ["one", "two", "my-app", "usage", "old"];
/// The Worker's.
const DEFAULTS: Defaults = Defaults {
    max_bytes: 30_000_000_000,
    max_puts: 300_000,
    max_requests: 3_000_000,
    max_rows: 5_000_000,
};

/// What outlives the request that set it.
struct Plan {
    projects: Map<String, Json>,
    host: Option<String>,
    chance: f64,
}

struct Bench {
    stores: BTreeMap<&'static str, (Shared, Files)>,
    plan: Mutex<Plan>,
    /// Seconds that the program's clock runs ahead.
    ahead: Arc<AtomicI64>,
    keys_url: String,
    who: Gitlab<Outer>,
    cloud: Option<Front>,
}

/// The world with the plan's clock and chance, and with a stand-in for GitLab.
#[derive(Clone)]
struct Outer {
    ahead: Arc<AtomicI64>,
    chance: f64,
    keys_url: String,
}
impl Outside for Outer {
    fn now(&self) -> i64 {
        World::default().now() + self.ahead.load(Relaxed) * 1000
    }
    fn chance(&self) -> f64 {
        self.chance
    }
    fn upload_id(&self) -> String {
        World::default().upload_id()
    }
    fn log(&self, error: bool, line: &str) {
        World::default().log(error, line);
    }
    async fn sleep(&self, ms: u32) {
        World::default().sleep(ms).await;
    }
    async fn fetch(&self, url: &str) -> Result<Vec<u8>> {
        if url != "https://gitlab.com/oauth/discovery/keys" {
            return Err(Error(format!("a test may not fetch {url}")));
        }
        World::default().fetch(&self.keys_url).await
    }
}

impl Bench {
    fn out(&self) -> Outer {
        Outer {
            ahead: Arc::clone(&self.ahead),
            chance: self.plan.lock().unwrap().chance,
            keys_url: self.keys_url.clone(),
        }
    }

    /// The projects as a program with these settings would have them.
    fn site(&self) -> Site<Shared, Files> {
        let plan = self.plan.lock().unwrap();
        let project = |(name, config): (&String, &Json)| {
            let (db, files) = self.stores[name.as_str()].clone();
            (name.clone(), open(name, config, &DEFAULTS, db, files))
        };
        Site {
            host: plan.host.clone(),
            projects: plan.projects.iter().map(project).collect(),
        }
    }

    async fn answer(self: Arc<Self>, request: Request<Incoming>) -> Answer {
        let cloud = self.cloud.as_ref().filter(|_| request.uri().path() == "/test/cloud");
        if request.uri().path() != "/test" && cloud.is_none() {
            return server::respond(&self.site(), &self.cloud, &self.who, &self.out(), request, |_| {}).await;
        }
        let body = request.into_body().collect().await.unwrap().to_bytes();
        let ask = serde_json::from_slice(&body).unwrap();
        let told = match cloud {
            Some(cloud) => Ok(pass_on(&cloud.lookups().cloud, &ask, &self.out()).await),
            None => self.tell(&ask).await,
        };
        match told {
            Ok(told) => server::text(200, told.to_string()),
            Err(error) => server::text(500, error.0),
        }
    }

    async fn tell(&self, ask: &Json) -> Result<Json> {
        self.set(ask);
        let (db, files) = &self.stores[ask["project"].as_str().unwrap_or("one")];
        for (key, body) in ask["objects"].as_object().into_iter().flatten() {
            let Some(text) = body.as_str() else {
                files.delete(std::slice::from_ref(key)).await?;
                continue;
            };
            let mut body: Body = Box::new(std::io::Cursor::new(text.to_string()));
            files.put(key, &mut body, Sha256::digest(text).into()).await?;
        }
        let texts = ask["sql"].as_array().into_iter().flatten();
        let texts = texts.map(|text| text.as_str().unwrap().to_string()).collect();
        let rows = db.with(move |database| script(database, texts)).await?;
        let out = self.out();
        if ask["tick"] == true {
            tick(&self.site(), &out).await;
        }
        if let Some(mark) = ask.get("mark") {
            for error in [false, true] {
                out.log(error, &json!({ "mark": mark }).to_string());
            }
        }
        let objects = files.list(None).await?.objects;
        Ok(json!({
            "rows": rows.into_iter().map(Json::from).collect::<Vec<_>>(),
            "objects": objects.into_iter().map(|object| object.key).collect::<Vec<_>>(),
            "now": out.now() as f64 / 1000.0,
        }))
    }

    fn set(&self, ask: &Json) {
        let mut plan = self.plan.lock().unwrap();
        if let Some(projects) = ask["projects"].as_object() {
            plan.projects = projects.clone();
        }
        if let Some(host) = ask.get("host") {
            plan.host = host.as_str().map(String::from);
        }
        if let Some(chance) = ask["chance"].as_f64() {
            plan.chance = chance;
        }
        if let Some(ahead) = ask["ahead"].as_i64() {
            self.ahead.store(ahead, Relaxed);
        }
    }
}

/// Sends one request to the cloud, as a lookup or an upload of a site does.
async fn pass_on(cloud: &Cloud<Http>, ask: &Json, out: &Outer) -> Json {
    let text = |key: &str| ask[key].as_str().unwrap_or_default();
    let upload = ask["body"].as_str().map(|body| {
        let bytes: Body = Box::new(std::io::Cursor::new(body.to_string()));
        (body.len() as u64, bytes)
    });
    let request = Ask {
        project: "one",
        kind: text("kind"),
        hash: text("hash"),
        login: text("login"),
        upload,
    };
    match cloud.ask(text("who"), request, out).await {
        Said::Away => json!({ "said": "away" }),
        Said::Bad(reason) => json!({ "said": "bad", "words": reason }),
        Said::Paused(status, words) => json!({ "said": "paused", "status": status, "words": words }),
        Said::Answer(meaning, mut reply) => {
            let mut body = vec![];
            let read = reply.body.read_to_end(&mut body).await;
            json!({
                "said": format!("{meaning:?}"),
                "status": reply.status,
                "words": reply.words,
                "outcome": reply.outcome,
                "body": read.map_or_else(|error| format!("broken: {error}"), |_| String::from_utf8(body).unwrap()),
            })
        }
    }
}

/// Runs texts of one or more statements in one transaction. Returns what the last one found.
fn script(database: &mut Database, texts: Vec<String>) -> Result<Vec<Row>> {
    let ran = database.transaction(|connection, tick| {
        let mut rows = vec![];
        for text in &texts {
            let mut batch = Batch::new(connection, text);
            while let Some(mut statement) = batch.next()? {
                tick();
                rows = run(connection, &mut statement, vec![])?.rows;
            }
        }
        Ok(rows)
    });
    ran.map_err(failed)
}

async fn bench() -> Result<()> {
    let setting = |name: &str| std::env::var(name).map_err(|_| Error(format!("set {name}")));
    let (state, keys_url) = (setting("STATE")?, setting("KEYS_URL")?);
    let port = setting("PORT")?.parse().map_err(failed)?;
    let cloud = match std::env::var("CLOUD_URL") {
        Ok(url) => {
            let door = std::env::var("DOOR_FILE").ok();
            let door = door.map(|path| Door::read(&path)).transpose()?;
            Some(Front::new(Http::new(&url, door)?))
        }
        Err(_) => None,
    };
    let ahead = Arc::new(AtomicI64::new(0));
    let mut stores = BTreeMap::new();
    for name in PROJECTS {
        let folder = Path::new(&state).join(name);
        let files = Files::open(&folder)?;
        let ahead = Arc::clone(&ahead);
        let clock = Box::new(move || World::default().now() / 1000 + ahead.load(Relaxed));
        let mut database = Database::open(&folder.join("db.sqlite"), clock)?;
        // The suite makes the tables of a program without a cloud, but knows nothing of a site's.
        if cloud.is_some() {
            database.migrate()?;
        }
        stores.insert(name, (Shared::new(database), files));
    }
    let outer = Outer {
        ahead: Arc::clone(&ahead),
        chance: 1.0,
        keys_url: keys_url.clone(),
    };
    let plan = Plan {
        projects: Map::new(),
        host: None,
        chance: 1.0,
    };
    let bench = Arc::new(Bench {
        stores,
        plan: Mutex::new(plan),
        ahead,
        keys_url,
        who: Gitlab::new(outer),
        cloud,
    });
    let listener = TcpListener::bind(("127.0.0.1", port)).await.map_err(failed)?;
    server::listen(listener, World::default(), CancellationToken::new(), move |request| {
        Arc::clone(&bench).answer(request)
    })
    .await;
    Ok(())
}

fn main() -> ExitCode {
    // With arguments it is the shipped program, except that a test signs its tokens.
    if std::env::args().len() > 1 {
        let keys_url = std::env::var("KEYS_URL").expect("set KEYS_URL");
        return program::main(World {
            keys_url: Some(keys_url.leak()),
        });
    }
    // The runner holds the other end. When it dies in any way, nothing may stay behind.
    std::thread::spawn(|| {
        let _ = std::io::stdin().read_to_end(&mut vec![]);
        std::process::exit(0);
    });
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build();
    runtime.unwrap().block_on(bench()).unwrap();
    ExitCode::SUCCESS
}
