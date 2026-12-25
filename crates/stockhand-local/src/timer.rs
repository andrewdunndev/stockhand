use std::time::Duration;

use stockhand_core::app::{Site, figures, tick};
use tokio::sync::Notify;
use tokio::time::{sleep, timeout};

use crate::database::Shared;
use crate::files::Files;
use crate::outside::World;

const HOUR: Duration = Duration::from_secs(3600);
/// After a run that failed.
const AGAIN: Duration = Duration::from_secs(600);
/// Between two runs, however often `room` asks.
const PAUSE: Duration = Duration::from_secs(60);

/// Runs the projects' hourly work whenever the last run of one is an hour old, or when `room` is notified.
pub async fn run(site: &Site<Shared, Files>, room: &Notify) {
    let mut wait = due(site).await;
    loop {
        // Whichever comes first.
        let _ = timeout(wait, room.notified()).await;
        tick(site, &World::default()).await;
        sleep(PAUSE).await;
        wait = due(site).await;
        if wait.is_zero() {
            wait = AGAIN - PAUSE;
        }
    }
}

/// How long until the oldest run is an hour old. One that cannot be read is due.
async fn due(site: &Site<Shared, Files>) -> Duration {
    let left = |figures: stockhand_core::Result<stockhand_core::usage::Figures>| {
        let age = figures.map_or(u64::MAX, |figures| figures.age.max(0) as u64);
        HOUR.saturating_sub(Duration::from_secs(age))
    };
    let all = figures(site).await.into_iter();
    all.map(|(_, figures)| left(figures)).min().unwrap_or(HOUR)
}
