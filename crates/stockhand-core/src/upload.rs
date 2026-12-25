//! Uploads of a site. They go to the cloud first, and only what the cloud has is kept here too. The client gets the
//! cloud's answer, whatever the site's own store says.

use crate::cache::{Answer, CLOUD, batch, count_rows, put_file, put_result, run};
use crate::lookup::{Lookup, Lookups, Word};
use crate::sql::sql;
use crate::upstream::{Ask, Flaw, Meaning, Reply, Said, Upstream};
use crate::{Blobs, Db, Error, Outside, Result, Stmt};

impl<U: Upstream> Lookups<U> {
    /// Sends a file on. If the answer is a 200, the cloud has it.
    pub async fn pass_file<D, B, O: Outside, S>(
        &self,
        upload: &Lookup<D, B, O>,
        size: u64,
        body: U::Body,
    ) -> Result<Answer<S>> {
        let (answer, _) = self.pass(upload, "cas", size, body).await?;
        Ok(answer)
    }

    /// Stores a file that is on its way to the cloud. `body` must not end before the cloud has it: if that does not
    /// happen, it fails and notes a flaw.
    pub async fn keep_file<D: Db, B: Blobs, O: Outside>(
        &self,
        upload: &Lookup<D, B, O>,
        size: i64,
        mut body: B::Body,
        flaw: &Flaw,
    ) {
        match put_file(&mut upload.visit(), &upload.hash, size, &mut body).await {
            Ok(answer) if answer.status == 507 => self.close(upload),
            Ok(_) => {}
            Err(_) if flaw.take().is_some() => {}
            Err(Error(error)) => {
                self.close(upload);
                upload.failed(&error);
            }
        }
    }

    /// Sends a result on. Gives the cloud's word on it if it is to be kept here too.
    pub async fn pass_result<D: Db, B, O: Outside, S>(
        &self,
        upload: &Lookup<D, B, O>,
        body: &[u8],
    ) -> Result<(Answer<S>, Option<Word>)> {
        let p = upload.visit();
        let before = Stmt::new(sql!("SELECT ${TODAY} AS today, changes FROM cloud"));
        let before = run(&p.project.db, before).await;
        let began = p.out.now();
        let bytes = self.cloud.whole(body.to_vec());
        let (answer, reply) = self.pass(upload, "ac", body.len() as u64, bytes).await?;
        let Some(reply) = reply else {
            return Ok((answer, None));
        };
        if answer.status == 200 {
            self.stored(&p.project.name, &upload.hash);
        }
        let word = async {
            let before = before?;
            let Some(row) = before.rows.first() else {
                return Ok(None);
            };
            let (day, changes) = (row.int("today"), row.int("changes"));
            let epoch = reply.epoch.unwrap_or_default();
            let current = self.hear(&p, &epoch, changes, began).await?;
            // The first result stays there, and this one may be another. The next lookup gets the first.
            let kept = answer.status == 200 && reply.outcome == "stored";
            let word = Word {
                day,
                epoch,
                changes,
                writer: reply.writer,
                confirmed: reply.confirmed,
            };
            Ok(Some(word).filter(|word| kept && current && !p.project.removed.contains(&word.writer)))
        };
        // The cloud's answer stands, whatever goes wrong here.
        let word = word.await.unwrap_or_else(|Error(error)| {
            upload.failed(&error);
            None
        });
        Ok((answer, word))
    }

    /// Stores a result that the cloud has just stored. Without its files it is left to the next lookup.
    pub async fn keep_result<D: Db, B: Blobs, O: Outside>(&self, upload: &Lookup<D, B, O>, body: &[u8], word: &Word) {
        let mut p = upload.visit();
        let kept = async {
            if word.confirm(&p, &upload.hash, body).await? {
                return Ok(200);
            }
            p.writer.clone_from(&word.writer);
            let kept = put_result(&mut p, &upload.hash, body).await?;
            if kept.status == 200 {
                let noted = batch(&p.project.db, [word.note(&upload.hash, body)]).await?;
                count_rows(&p, &noted).await;
            }
            Ok(kept.status)
        };
        match kept.await {
            Ok(507) => self.close(upload),
            Ok(_) => {}
            Err(Error(error)) => {
                self.close(upload);
                upload.failed(&error);
            }
        }
    }

    /// Sends an upload, and says what the client gets for it. The cloud's own answer comes with it if it has an epoch.
    async fn pass<D, B, O: Outside, S>(
        &self,
        upload: &Lookup<D, B, O>,
        kind: &str,
        size: u64,
        body: U::Body,
    ) -> Result<(Answer<S>, Option<Reply<U::Body>>)> {
        let ask = Ask {
            upload: Some((size, body)),
            ..upload.ask(kind, &upload.hash)
        };
        // Never a 503, which Bazel sends again.
        let none = |why: String| Ok((Answer::new(507, why), None));
        let (meaning, reply) = match self.cloud.ask(&upload.who, ask, &upload.out).await {
            Said::Answer(meaning, reply) => (meaning, reply),
            Said::Paused(status, words) => return Ok((said(status, words), None)),
            Said::Bad(why) => return none(format!("the cloud gave no usable answer: {why}")),
            Said::Away => return none("the cloud does not answer, it is asked again once a minute".into()),
            Said::Broken(why) => return Err(Error(format!("the bytes did not come to their end: {why}"))),
        };
        Ok(match meaning {
            Meaning::Good => {
                // If it does not say, the result there may be another.
                let outcome = if reply.outcome == "stored" { "stored" } else { "known" };
                let answer = Answer {
                    writer: reply.writer.clone(),
                    confirmed: reply.confirmed.clone(),
                    ..said(200, outcome.into())
                };
                (answer, Some(reply))
            }
            Meaning::Stranger | Meaning::TooLarge => (said(reply.status, reply.words), None),
            _ => (said(reply.status, reply.words.clone()), Some(reply)),
        })
    }
}

/// What the cloud says, now or a moment ago.
fn said<S>(status: u16, words: String) -> Answer<S> {
    Answer {
        from: Some(CLOUD),
        ..Answer::new(status, words)
    }
}
