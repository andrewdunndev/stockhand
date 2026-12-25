use std::fs::Metadata;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use sha2::{Digest, Sha256};
use stockhand_core::{Blobs, Error, Object, Page, Result, Stored};
use tokio::fs::File;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::task::spawn_blocking;
use uuid::Uuid;

/// What one read or write of a file holds in memory.
pub const BUFFER: usize = 64 * 1024;
/// The most keys that a page lists.
const PAGE: usize = 1000;

/// One project's large files: `blobs/<first two characters of the key>/<key>`, and `tmp/` for those on their way.
#[derive(Clone)]
pub struct Files {
    blobs: PathBuf,
    tmp: PathBuf,
}

/// The bytes of a request, or of a file for an answer.
pub type Body = Box<dyn AsyncRead + Send + Unpin>;

impl Files {
    /// Makes the folders if they are not there. No other program may use them: what is on its way is deleted.
    pub fn open(folder: &Path) -> Result<Self> {
        let (blobs, tmp) = (folder.join("blobs"), folder.join("tmp"));
        found(std::fs::remove_dir_all(&tmp)).map_err(at(&tmp))?;
        for path in [&blobs, &tmp] {
            std::fs::create_dir_all(path).map_err(at(path))?;
        }
        Ok(Files { blobs, tmp })
    }

    fn path(&self, key: &str) -> PathBuf {
        self.blobs.join(shard(key)).join(encode(key))
    }

    async fn write(&self, key: &str, body: &mut Body, sha256: [u8; 32]) -> io::Result<Stored> {
        let tmp = Temporary(self.tmp.join(Uuid::new_v4().to_string()));
        let mut file = File::create_new(&tmp.0).await?;
        file.set_max_buf_size(BUFFER);
        let mut hash = Sha256::new();
        let mut buffer = vec![0; BUFFER];
        loop {
            let length = body.read(&mut buffer).await?;
            let Some(bytes @ [_, ..]) = buffer.get(..length) else {
                break;
            };
            hash.update(bytes);
            file.write_all(bytes).await?;
        }
        if <[u8; 32]>::from(hash.finalize()) != sha256 {
            return Ok(Stored::WrongHash);
        }
        file.flush().await?;
        // A name must not be there before its bytes, even after a power failure.
        file.sync_all().await?;
        let folder = self.blobs.join(shard(key));
        if !tokio::fs::try_exists(&folder).await? {
            tokio::fs::create_dir_all(&folder).await?;
            File::open(&self.blobs).await?.sync_all().await?;
        }
        tokio::fs::rename(&tmp.0, self.path(key)).await?;
        File::open(&folder).await?.sync_all().await?;
        Ok(Stored::Yes)
    }

    fn page(&self, after: Option<&str>) -> io::Result<Page> {
        let first = after.map(first_two);
        let mut shards = names(&self.blobs)?;
        shards.retain(|shard| first.as_ref().is_none_or(|first| shard >= first));
        shards.sort();
        let mut keys = vec![];
        for shard in shards {
            let mut found = names(&self.blobs.join(encode(&shard)))?;
            found.retain(|key| after.is_none_or(|after| key.as_str() > after));
            found.sort();
            keys.extend(found);
            if keys.len() > PAGE {
                break;
            }
        }
        let more = keys.len() > PAGE;
        keys.truncate(PAGE);
        let next = keys.last().filter(|_| more).cloned();
        let mut objects = vec![];
        for key in keys {
            // It may have been deleted since.
            if let Some(metadata) = found(std::fs::metadata(self.path(&key)))? {
                let uploaded = seconds(&metadata)?;
                objects.push(Object { key, uploaded });
            }
        }
        Ok(Page { objects, next })
    }
}

impl Blobs for Files {
    type Body = Body;

    async fn put(&self, key: &str, body: &mut Body, sha256: [u8; 32]) -> Result<Stored> {
        match self.write(key, body, sha256).await {
            Err(error) if matches!(error.kind(), ErrorKind::StorageFull | ErrorKind::QuotaExceeded) => {
                Ok(Stored::NoSpace)
            }
            stored => stored.map_err(at(&self.path(key))),
        }
    }

    async fn get(&self, key: &str) -> Result<Option<(i64, Body)>> {
        let path = self.path(key);
        let Some(mut file) = found(File::open(&path).await).map_err(at(&path))? else {
            return Ok(None);
        };
        file.set_max_buf_size(BUFFER);
        let size = file.metadata().await.map_err(at(&path))?.len() as i64;
        Ok(Some((size, Box::new(file))))
    }

    async fn read(&self, body: &mut Body) -> Result<Vec<u8>> {
        let mut bytes = vec![];
        let read = body.read_to_end(&mut bytes).await;
        read.map_err(|error| Error(format!("the bytes did not come to their end: {error}")))?;
        Ok(bytes)
    }

    async fn delete(&self, keys: &[String]) -> Result<()> {
        for path in keys.iter().map(|key| self.path(key)) {
            found(tokio::fs::remove_file(&path).await).map_err(at(&path))?;
        }
        Ok(())
    }

    async fn list(&self, after: Option<&str>) -> Result<Page> {
        let (files, after) = (self.clone(), after.map(String::from));
        let page = spawn_blocking(move || files.page(after.as_deref()));
        page.await.map_err(io::Error::from).flatten().map_err(at(&self.blobs))
    }
}

/// Goes when it is dropped, unless it was moved to its place.
struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        // What stays is deleted at the next start.
        let _ = std::fs::remove_file(&self.0);
    }
}

fn at(path: &Path) -> impl Fn(io::Error) -> Error {
    move |error| Error(format!("{}: {error}", path.display()))
}

/// None for what is not there.
fn found<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        result => result.map(Some),
    }
}

/// When it was written, in whole seconds since 1970.
fn seconds(metadata: &Metadata) -> io::Result<i64> {
    let since = metadata.modified()?.duration_since(UNIX_EPOCH);
    Ok(since.map_or(0, |since| since.as_secs() as i64))
}

/// A key as the name of a file. A key is no path: one may go on where another ends, or be `..`.
fn encode(key: &str) -> String {
    key.replace('%', "%25").replace('/', "%2F").replace('.', "%2E")
}
fn decode(name: &str) -> String {
    name.replace("%2E", ".").replace("%2F", "/").replace("%25", "%")
}
fn first_two(key: &str) -> String {
    key.chars().take(2).collect()
}
fn shard(key: &str) -> String {
    encode(&first_two(key))
}

/// The keys that the names in a folder stand for.
fn names(folder: &Path) -> io::Result<Vec<String>> {
    let entries = std::fs::read_dir(folder)?;
    let name = |entry: io::Result<std::fs::DirEntry>| Ok(decode(&entry?.file_name().to_string_lossy()));
    entries.map(name).collect()
}
