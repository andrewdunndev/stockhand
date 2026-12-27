use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::{Mutex, PoisonError};

use stockhand_core::Outside;
use stockhand_core::app::{Served, Site, figures};

use crate::database::Shared;
use crate::files::{Body, Files};
use crate::front::Front;
use crate::outside::World;

/// How Prometheus knows the format.
pub const TYPE: &str = "text/plain; version=0.0.4";

/// The answers since the start, by their labels.
#[derive(Default)]
pub struct Metrics(Mutex<BTreeMap<String, u64>>);

impl Metrics {
    pub fn count(&self, method: &str, served: &Served<Body>) {
        let mut labels = String::new();
        if let Some(project) = &served.project {
            labels = format!("project=\"{project}\",");
        }
        // Any other word is the client's, and there is no end of them.
        let method = if ["GET", "PUT"].contains(&method) {
            method
        } else {
            "other"
        };
        let (kind, status) = (&served.kind, served.status);
        labels += &format!("kind=\"{kind}\",method=\"{method}\",status=\"{status}\"");
        *self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(labels)
            .or_default() += 1;
    }

    /// All of them, and what the projects hold now, as Prometheus reads it. A project that fails has only
    /// `failed`: the log says why.
    pub async fn text(&self, site: &Site<Shared, Files>, cloud: Option<&Front>) -> String {
        let (mut runs, mut bytes, mut most) = (String::new(), String::new(), String::new());
        let mut failed: BTreeMap<&str, u8> = site.projects.keys().map(|name| (name.as_str(), 1)).collect();
        for (name, figures) in figures(site).await {
            let Ok(figures) = figures else { continue };
            failed.insert(name, 0);
            let run = World::default().now() / 1000 - figures.age;
            // Writing to a String cannot fail.
            let _ = writeln!(runs, "stockhand_last_run_timestamp_seconds{{project=\"{name}\"}} {run}");
            for (store, size) in [("blobs", figures.blobs), ("db", figures.database)] {
                let _ = writeln!(bytes, "stockhand_bytes{{project=\"{name}\",store=\"{store}\"}} {size}");
            }
            let _ = writeln!(most, "stockhand_max_bytes{{project=\"{name}\"}} {}", figures.max_bytes);
        }
        let failed = failed
            .iter()
            .map(|(name, failed)| format!("stockhand_project_failed{{project=\"{name}\"}} {failed}\n"));
        let mut answers = String::new();
        for (labels, count) in self.0.lock().unwrap_or_else(PoisonError::into_inner).iter() {
            let _ = writeln!(answers, "stockhand_answers_total{{{labels}}} {count}");
        }
        let mut all = vec![
            ("project_failed gauge", failed.collect()),
            ("last_run_timestamp_seconds gauge", runs),
            ("bytes gauge", bytes),
            ("max_bytes gauge", most),
            ("answers_total counter", answers),
        ];
        if let Some(cloud) = cloud.map(Front::cloud) {
            let mut requests = String::new();
            for (sent, count) in cloud.counts() {
                let (project, kind) = (sent.project, sent.kind);
                let method = if sent.upload { "PUT" } else { "GET" };
                let status = sent.status.map_or("none".into(), |status| status.to_string());
                let labels = format!("project=\"{project}\",kind=\"{kind}\",method=\"{method}\",status=\"{status}\"");
                let _ = writeln!(requests, "stockhand_cloud_requests_total{{{labels}}} {count}");
            }
            let away = u8::from(cloud.is_missed());
            all.push(("cloud_requests_total counter", requests));
            all.push(("cloud_away gauge", format!("stockhand_cloud_away {away}\n")));
        }
        let lines = |(kind, lines)| format!("# TYPE stockhand_{kind}\n{lines}");
        all.into_iter().map(lines).collect()
    }
}
