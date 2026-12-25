use std::io::Write;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use stockhand_core::identity::KEYS_TIMEOUT;
use stockhand_core::{Error, Outside, Result, failed};
use tokio::task::spawn_blocking;
use ureq::Agent;
use ureq::tls::TlsConfig;
use uuid::Uuid;

/// The machine's clock, chance and network, and the log on stdout and stderr.
#[derive(Clone, Copy)]
pub struct World;

impl Outside for World {
    fn now(&self) -> i64 {
        let since = SystemTime::now().duration_since(UNIX_EPOCH);
        since.map_or(0, |since| since.as_millis() as i64)
    }

    fn chance(&self) -> f64 {
        // As many bits as a float holds. Without chance nothing is sampled.
        getrandom::u64().map_or(1.0, |bits| (bits >> 11) as f64 / (1_u64 << 53) as f64)
    }

    fn upload_id(&self) -> String {
        Uuid::new_v4().to_string()
    }

    fn log(&self, error: bool, line: &str) {
        let line = format!("{line}\n");
        // Nobody could be told that the log is gone.
        let _ = match error {
            true => std::io::stderr().write_all(line.as_bytes()),
            false => std::io::stdout().write_all(line.as_bytes()),
        };
    }

    async fn sleep(&self, ms: u32) {
        tokio::time::sleep(Duration::from_millis(ms.into())).await;
    }

    async fn fetch(&self, url: &str) -> Result<Vec<u8>> {
        let url = url.to_string();
        spawn_blocking(move || fetch(&url)).await.map_err(failed)?
    }
}

fn fetch(url: &str) -> Result<Vec<u8>> {
    #[expect(
        deprecated,
        reason = "it cannot do key exchange after quantum computers, and what we fetch is public"
    )]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls = TlsConfig::builder()
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let config = Agent::config_builder()
        .tls_config(tls)
        .timeout_global(Some(Duration::from_millis(KEYS_TIMEOUT as u64)))
        .max_redirects(0)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .build();
    let mut response = Agent::new_with_config(config).get(url).call().map_err(failed)?;
    if !response.status().is_success() {
        return Err(Error(format!("status {}", response.status().as_u16())));
    }
    response.body_mut().read_to_vec().map_err(failed)
}
