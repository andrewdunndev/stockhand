use std::io::Write;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustls::crypto::CryptoProvider;
use stockhand_core::identity::KEYS_TIMEOUT;
use stockhand_core::{Error, Outside, Result, failed};
use tokio::task::spawn_blocking;
use ureq::tls::TlsConfig;
use ureq::{Agent, Proxy};
use uuid::Uuid;

/// The machine's clock, chance and network, and the log on stdout and stderr.
#[derive(Clone, Copy, Default)]
pub struct World {
    /// Where to look for GitLab's keys instead. Only a test has such a place, and no setting names one.
    pub keys_url: Option<&'static str>,
    /// And where a site finds its cloud, in place of `https://<host>`.
    pub cloud_url: Option<&'static str>,
}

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
        let url = self.keys_url.unwrap_or(url).to_string();
        let asked = spawn_blocking(move || ask(&url, Proxy::try_from_env())).await;
        match asked.map_err(failed)?? {
            (200..=299, body) => Ok(body),
            (status, _) => Err(Error(format!("status {status}"))),
        }
    }
}

/// What TLS uses here.
#[expect(
    deprecated,
    reason = "it cannot do key exchange after quantum computers; a job's login has ended long before, and a door value can be changed"
)]
pub fn cryptography() -> CryptoProvider {
    rustls::crypto::ring::default_provider()
}

/// The status and the body of what a GET brings, within `KEYS_TIMEOUT`. Blocks its thread.
pub fn ask(url: &str, proxy: Option<Proxy>) -> Result<(u16, Vec<u8>)> {
    let tls = TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(cryptography()))
        .build();
    let config = Agent::config_builder()
        .tls_config(tls)
        .proxy(proxy)
        .timeout_global(Some(Duration::from_millis(KEYS_TIMEOUT as u64)))
        .max_redirects(0)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .build();
    let mut response = Agent::new_with_config(config).get(url).call().map_err(failed)?;
    let body = response.body_mut().read_to_vec().map_err(failed)?;
    Ok((response.status().as_u16(), body))
}
