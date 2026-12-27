use std::collections::BTreeMap;
use std::fs::{File, TryLockError};
use std::io::{Write, stderr, stdout};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use hyper::Request;
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HeaderValue};
use serde_json::json;
use stockhand_core::app::{Defaults, Site, open, tell_mistakes};
use stockhand_core::identity::Gitlab;
use stockhand_core::{Error, Outside, Result, failed};
use tokio::net::TcpListener;
use tokio::runtime::Builder;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::cloud::{Door, Http};
use crate::database::{Database, Shared};
use crate::files::Files;
use crate::front::Front;
use crate::metrics::{self, Metrics};
use crate::outside::{World, ask};
use crate::server::{self, Answer, respond};
use crate::settings::{Settings, Upstream};
use crate::timer;

const HELP: &str = "use stockhand serve <file>, stockhand check <file>, stockhand health <file> or stockhand --version";
/// The largest number that every reader of JSON takes exactly.
const NO_LIMIT: i64 = 9_007_199_254_740_991;
/// The limits by month and day guard a bill, which this program has not.
const DEFAULTS: Defaults = Defaults {
    max_bytes: 30_000_000_000,
    max_puts: NO_LIMIT,
    max_requests: NO_LIMIT,
    max_rows: NO_LIMIT,
};
/// How long a program that was killed may still hold the data.
const LOCK: Duration = Duration::from_secs(5);

/// What the command line asks for.
pub fn main(world: World) -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let done = match arguments.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--version"] => {
            let _ = writeln!(stdout(), "stockhand {}", env!("CARGO_PKG_VERSION"));
            Ok(ExitCode::SUCCESS)
        }
        ["serve", file] => Settings::read(file).and_then(|settings| serve(settings, world)),
        ["check", file] => Settings::check(file).map(|()| {
            let _ = writeln!(stdout(), "{file}: no mistakes");
            ExitCode::SUCCESS
        }),
        ["health", file] => Settings::read(file).map(|settings| health(settings.listen)),
        _ => Err(Error(HELP.into())),
    };
    done.unwrap_or_else(|error| {
        let _ = writeln!(stderr(), "stockhand: {error}");
        ExitCode::from(2)
    })
}

/// Asks the running program, for a container's health check.
fn health(listen: SocketAddr) -> ExitCode {
    let ip = match listen.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => Ipv4Addr::LOCALHOST.into(),
        IpAddr::V6(ip) if ip.is_unspecified() => Ipv6Addr::LOCALHOST.into(),
        ip => ip,
    };
    let address = SocketAddr::new(ip, listen.port());
    let (code, text) = match ask(&format!("http://{address}/healthz"), None) {
        Ok((200, text)) => (ExitCode::SUCCESS, text),
        Ok((_, text)) => (ExitCode::FAILURE, text),
        Err(error) => (ExitCode::FAILURE, format!("{address} does not answer: {error}").into()),
    };
    let _ = writeln!(stdout(), "{}", String::from_utf8_lossy(&text).trim_end());
    code
}

fn serve(settings: Settings, world: World) -> Result<ExitCode> {
    let upstream = settings.upstream.as_ref();
    let cloud = upstream.map(|upstream| front(upstream, world)).transpose()?;
    // Held until the end.
    let _lock = lock(&settings.data)?;
    let mut projects = BTreeMap::new();
    for (name, config) in &settings.projects {
        let (db, files) = stores(&settings.data.join(name))?;
        projects.insert(name.clone(), open(name, config, &DEFAULTS, db, files));
    }
    tell_removed(&settings).map_err(|error| unusable(&settings.data, error))?;
    let host = settings.host.clone();
    let runtime = Builder::new_multi_thread().enable_all().build().map_err(failed)?;
    let ran = runtime.block_on(run(&settings, world, Site { host, projects }, cloud));
    // Does not wait for what `listen` gave up on.
    runtime.shutdown_background();
    ran.map(|()| ExitCode::SUCCESS)
}

fn front(upstream: &Upstream, world: World) -> Result<Front> {
    let door = upstream.door_file.as_deref().map(Door::read).transpose()?;
    Ok(Front::new(Http::new(
        world.cloud_url.unwrap_or(&upstream.address),
        door,
    )?))
}

/// Makes sure that no other program uses the data. A project cannot have the lock's name.
fn lock(data: &Path) -> Result<File> {
    let file = std::fs::create_dir_all(data).and_then(|()| File::create(data.join(".lock")));
    let file = file.map_err(|error| unusable(data, error))?;
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) if start.elapsed() < LOCK => sleep(Duration::from_millis(100)),
            Err(TryLockError::WouldBlock) => {
                let data = data.display();
                return Err(Error(format!("another stockhand uses {data}, stop it first")));
            }
            Err(TryLockError::Error(error)) => return Err(unusable(data, error)),
        }
    }
}

fn unusable(data: &Path, error: std::io::Error) -> Error {
    let (data, user) = (data.display(), "the user that stockhand runs as");
    Error(format!(
        "cannot use {data}: {error}; it must be a folder that {user} may write to, with podman -v stockhand:{data}:U"
    ))
}

fn stores(folder: &Path) -> Result<(Shared, Files)> {
    let files = Files::open(folder)?;
    let path = folder.join("db.sqlite");
    let mut database = Database::open(&path, Box::new(|| World::default().now() / 1000))?;
    let migrated = database.migrate();
    migrated.map_err(|error| Error(format!("{}: {error}", path.display())))?;
    Ok((Shared::new(database), files))
}

fn tell_removed(settings: &Settings) -> std::io::Result<()> {
    for entry in std::fs::read_dir(&settings.data)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !settings.projects.contains_key(&name) && entry.path().join("db.sqlite").exists() {
            let note = format!(
                "not in the settings, so {} is not used and can be deleted",
                entry.path().display()
            );
            World::default().log(
                false,
                &json!({ "kind": "config", "project": name, "note": note }).to_string(),
            );
        }
    }
    Ok(())
}

struct Program {
    world: World,
    site: Site<Shared, Files>,
    cloud: Option<Front>,
    who: Gitlab<World>,
    metrics: Metrics,
    /// Notified when the timer should not wait for its hour.
    room: Notify,
}

async fn run(settings: &Settings, world: World, site: Site<Shared, Files>, cloud: Option<Front>) -> Result<()> {
    let stop = CancellationToken::new();
    for kind in [SignalKind::terminate(), SignalKind::interrupt()] {
        let (mut signal, stop) = (signal(kind).map_err(failed)?, stop.clone());
        tokio::spawn(async move {
            signal.recv().await;
            stop.cancel();
        });
    }
    let listener = bind("listen", settings.listen).await?;
    let who = Gitlab::new(world);
    tell_mistakes(&site, &who, &world);
    let program = Arc::new(Program {
        world,
        site,
        cloud,
        who,
        metrics: Metrics::default(),
        room: Notify::new(),
    });
    if let Some(address) = settings.metrics {
        let (listener, program) = (bind("metrics", address).await?, Arc::clone(&program));
        let answer = move |request| Arc::clone(&program).tell(request);
        tokio::spawn(server::listen(listener, world, stop.clone(), answer));
    }
    let timed = Arc::clone(&program);
    tokio::spawn(async move { timer::run(&timed.site, &timed.room).await });
    let answer = move |request| Arc::clone(&program).answer(request);
    server::listen(listener, world, stop, answer).await;
    Ok(())
}

async fn bind(key: &str, address: SocketAddr) -> Result<TcpListener> {
    let bound = TcpListener::bind(address).await;
    bound.map_err(|error| {
        Error(format!(
            "cannot listen on {address}: {error}; change {key} or stop who has it"
        ))
    })
}

impl Program {
    async fn answer(self: Arc<Self>, request: Request<Incoming>) -> Answer {
        let method = request.method().clone();
        respond(&self.site, &self.cloud, &self.who, &self.world, request, |served| {
            self.metrics.count(method.as_str(), served);
            if served.wants_room {
                self.room.notify_one();
            }
        })
        .await
    }

    async fn tell(self: Arc<Self>, request: Request<Incoming>) -> Answer {
        if request.uri().path() != "/metrics" {
            return server::text(404, "no such path, use /metrics\n");
        }
        let mut answer = server::text(200, self.metrics.text(&self.site, self.cloud.as_ref()).await);
        let kind = HeaderValue::from_static(metrics::TYPE);
        answer.headers_mut().insert(CONTENT_TYPE, kind);
        answer
    }
}
