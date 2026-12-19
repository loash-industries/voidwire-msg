//! The sealer (spec 7.3): plans quilts from the queue, stores them through
//! the Walrus publisher, announces them with the GatewayCap and publishes
//! where each message landed.
//!
//! States, saved in `quilts` so a crash at any step resumes:
//!
//! | State       | Reached when                                         |
//! |-------------|------------------------------------------------------|
//! | `frozen`    | The message set and `quilt_seq` are fixed            |
//! | `stored`    | The publisher stored and certified the quilt         |
//! | `announced` | `gateway::announce` executed (skipped if unanchored) |
//! | `done`      | `sealed` and `quilt` items are on the feed           |
//!
//! The publisher encodes, registers and certifies the blob, so the spec's
//! `encoded`, `registered` and `stored` collapse into `stored`, and
//! `announce` runs in its own transaction after certification instead of
//! in the same PTB as `certify_blob`. Quilts run strictly one at a time:
//! the next quilt's `prev_blob_id` is the blob ID the publisher returns.
//!
//! Quilts are rebuilt from the frozen set on retry with the stored salt,
//! so a retried store sends the same bytes and Walrus answers with the same
//! blob ID.

use crate::api::{quilt_summary, QUILT_COLS};
use crate::app::{now_ms, AppState};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_postgres::{Client, GenericClient};
use voidwire_msg_chain::gateway::{quilt_sealed, Announce, GatewayChain, SealedEvent};
use voidwire_msg_chain::graphql::Owner;
use voidwire_msg_chain::keys::Ed25519Signer;
use voidwire_msg_chain::walrus::Publisher;
use voidwire_msg_protocol::bcs::Bcs;
use voidwire_msg_protocol::encoding::{b64url, hex0x};
use voidwire_msg_protocol::hash::bucket_of;
use voidwire_msg_protocol::names::{
    chunk_patch_name, dir_patch_name, known, pack_name, META_PATCH,
};
use voidwire_msg_protocol::planner::{self, pack_and_plan, Grid, Plan};
use voidwire_msg_protocol::record::{dir_record, meta_record, pack_record};
use voidwire_msg_protocol::{
    bloom, subjects, Address, BlobId, Directory, DirectoryEntry, DirectoryLink, Filter,
    MessagePack, MsgId, Position, QuiltMeta, QuiltMetaLink, Slot, ThreadEntry,
};

type R<T> = Result<T, String>;

fn s<E: std::fmt::Display + 'static>(e: E) -> String {
    // tokio-postgres's Display says only "db error"; show Postgres's message.
    match (&e as &dyn std::any::Any).downcast_ref::<tokio_postgres::Error>() {
        Some(pe) => crate::db::describe(pe),
        None => e.to_string(),
    }
}

/// Where the chain starts when this database has no quilts yet: the
/// cap's state at startup.
#[derive(Debug, Default, Clone)]
struct Base {
    quilt_seq: u64,
    head: Option<BlobId>,
    directory: Option<BlobId>,
}

pub struct Sealer {
    app: AppState,
    publisher: Publisher,
    chain: Option<Arc<GatewayChain>>,
    grid: Grid,
    base: Base,
    /// When expired Blobs were last looked for.
    burn_checked: Option<Instant>,
}

struct QuiltRow {
    quilt_seq: u64,
    salt: [u8; 16],
    frozen_at_ms: u64,
    dir_buckets: u16,
    prev_blob_id: Option<BlobId>,
    first_received_ms: Option<u64>,
    last_received_ms: Option<u64>,
    message_count: Option<u32>,
    filter: Option<Vec<u8>>,
    blob_id: Option<BlobId>,
    blob_object_id: Option<Address>,
    announce_digest: Option<String>,
    tx_digest: Option<String>,
}

struct Built {
    patches: Vec<(String, Vec<u8>)>,
    /// Each message and its slot.
    messages: Vec<(MsgId, Slot)>,
    chunks: Vec<(MsgId, i32, String)>,
    first_received_ms: u64,
    last_received_ms: u64,
    message_count: u32,
    filter: Vec<u8>,
    plan: Plan,
}

/// One of a thread's messages in a quilt being built: seq, msg_id, and its
/// place in accept order.
type ThreadMsg = (u64, MsgId, usize);

/// A quilt is full before its filter passes this many distinct tags (5.6, 5.7).
const MAX_FILTER_TAGS: usize = 50_000;

fn arr32(b: &[u8]) -> [u8; 32] {
    b.try_into().unwrap_or([0; 32])
}

fn uleb_len(n: u64) -> u64 {
    let mut l = 1;
    let mut v = n >> 7;
    while v > 0 {
        l += 1;
        v >>= 7;
    }
    l
}

/// An upper bound on the `~meta` record's size, for planning. Exact when
/// every thread entry has a `prev_blob_id`.
pub fn meta_len(entry_counts: impl Iterator<Item = u64>, distinct_tags: usize) -> u64 {
    let bits = (bloom::BITS_PER_TAG * distinct_tags as f64 / 8.0).ceil() as u64;
    let bloom_bcs = 1 + 16 + uleb_len(bits) + bits;
    let filter = 1 + known::FILTER_BLOOM.len() as u64 + uleb_len(bloom_bcs) + bloom_bcs;
    let (mut threads, mut n) = (0, 0);
    for c in entry_counts {
        // id, prev, term, first, last, msg_ids, slots, ext
        threads += 32 + 33 + 4 + 8 + 8 + uleb_len(c) + 16 * c + uleb_len(c) + 4 * c + 1;
        n += 1;
    }
    let link = 32 + 8 + 33 + 8 + 8 + 4 + uleb_len(n) + threads;
    let data = link + filter + 1;
    2 + 1 + 1 + 4 + 2 + uleb_len(data) + data
}

pub async fn run(app: AppState) {
    let url = app.cfg.raw.walrus.publisher_url.clone();
    if url.is_empty() {
        tracing::info!("no [walrus] publisher_url: sealing is off");
        return;
    }
    let chain = match make_chain(&app) {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("{e}; sealing is off");
            return;
        }
    };
    let mut sealer = Sealer {
        app,
        publisher: Publisher::new(url),
        chain,
        grid: Grid::WALRUS_1000,
        base: Base::default(),
        burn_checked: None,
    };
    loop {
        // One sealer at a time across instances (spec 7.8). The lock lives
        // as long as this connection.
        let lock = match sealer.lock().await {
            Ok(Some(c)) => c,
            Ok(None) => {
                tracing::debug!("another instance holds the sealer lock");
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            }
            Err(e) => {
                tracing::warn!("sealer lock: {e}");
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        if let Err(e) = sealer.load_base().await {
            tracing::error!("sealer: {e}");
            tokio::time::sleep(Duration::from_secs(30)).await;
            continue;
        }
        tracing::info!(
            announce = sealer.chain.is_some(),
            sealer = sealer.chain.as_ref().map(|c| hex0x(&c.address())),
            "sealer running"
        );
        let mut backoff = Duration::from_secs(1);
        while !lock.is_closed() {
            match sealer.step().await {
                Ok(true) => backoff = Duration::from_secs(1),
                Ok(false) => {
                    // Idle: burn expired Blobs, at most once an hour. It runs
                    // here so its transactions never race an announce for
                    // the sealer's gas coins.
                    if sealer
                        .burn_checked
                        .is_none_or(|t| t.elapsed() > Duration::from_secs(3600))
                    {
                        sealer.burn_checked = Some(Instant::now());
                        if let Err(e) = sealer.burn_expired().await {
                            tracing::warn!("burning expired Blobs: {e}");
                        }
                    }
                    tokio::select! {
                        _ = sealer.app.sealer_wake.notified() => {}
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    }
                    // Batch bursts: plan at most once a second.
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                Err(e) => {
                    tracing::warn!("sealer: {e}; retrying in {}s", backoff.as_secs());
                    sealer
                        .app
                        .metrics
                        .seal_failures
                        .fetch_add(1, Ordering::Relaxed);
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(60));
                }
            }
        }
        tracing::warn!("lost the sealer lock's connection; reacquiring");
    }
}

fn make_chain(app: &AppState) -> R<Option<Arc<GatewayChain>>> {
    if app.cfg.unanchored() {
        tracing::info!("unanchored: quilts are stored on Walrus but not announced on Sui");
        return Ok(None);
    }
    let key = app.cfg.sealer_key.as_deref().ok_or(
        "an anchored gateway needs a sealer key (VOIDWIRE_MSG_SEALER_KEY or [sui] sealer_key_file)",
    )?;
    let signer = Ed25519Signer::parse(key).map_err(|e| format!("sealer key: {e}"))?;
    Ok(Some(Arc::new(GatewayChain::new(
        app.sui.clone(),
        Arc::new(signer),
        app.cfg.package_id,
        app.cfg.raw.sui.gas_budget,
    ))))
}

impl Sealer {
    async fn lock(&self) -> R<Option<Client>> {
        let c = self.app.db.dedicated().await.map_err(s)?;
        // 0x5175696c74, "Quilt".
        let got: bool = c
            .query_one("SELECT pg_try_advisory_lock(349862194292)", &[])
            .await
            .map_err(s)?
            .get(0);
        Ok(got.then_some(c))
    }

    /// Reads the cap: who holds it, and where its chain is.
    async fn load_base(&mut self) -> R<()> {
        let Some(chain) = &self.chain else {
            return Ok(());
        };
        let gw = self.app.cfg.gateway_id;
        let o = self
            .app
            .sui
            .object(&gw)
            .await
            .map_err(s)?
            .ok_or_else(|| format!("no GatewayCap {} on chain", hex0x(&gw)))?;
        if o.owner != Owner::Address(chain.address()) {
            return Err(format!(
                "GatewayCap {} is owned by {:?}, not the sealer key {}",
                hex0x(&gw),
                o.owner,
                hex0x(&chain.address())
            ));
        }
        let cap = chain.read_cap(&gw).await.map_err(s)?;
        let c = self.app.db.get().await.map_err(s)?;
        let newest: Option<i64> = c
            .query_one("SELECT max(quilt_seq) FROM quilts", &[])
            .await
            .map_err(s)?
            .get(0);
        if cap.quilt_seq > newest.unwrap_or(0) as u64 && newest.is_some() {
            return Err(format!(
                "the cap has announced quilt {} but this database only knows up to {}: another database is sealing for this gateway",
                cap.quilt_seq,
                newest.unwrap_or(0)
            ));
        }
        self.base = Base {
            quilt_seq: cap.quilt_seq,
            head: cap.head,
            directory: cap.directory,
        };
        let balance = self
            .app
            .sui
            .sui_balance(&chain.address())
            .await
            .unwrap_or(0);
        if balance < chain.gas_budget {
            tracing::warn!(
                "sealer {} has {} MIST, less than one gas budget",
                hex0x(&chain.address()),
                balance
            );
        }
        Ok(())
    }

    /// Advances one quilt one state, or freezes a new one. False when
    /// there's nothing to do yet.
    async fn step(&mut self) -> R<bool> {
        let pending = {
            let c = self.app.db.get().await.map_err(s)?;
            c.query_opt("SELECT quilt_seq, state FROM quilts WHERE state <> 'done' ORDER BY quilt_seq LIMIT 1", &[]).await.map_err(s)?
        };
        if let Some(r) = pending {
            let seq = r.get::<_, i64>(0) as u64;
            match r.get::<_, &str>(1) {
                "frozen" => self.store(seq).await?,
                "stored" => self.announce(seq).await?,
                "announced" => self.finish(seq).await?,
                other => return Err(format!("quilt {seq} is in unknown state {other:?}")),
            }
            return Ok(true);
        }
        self.maybe_freeze().await
    }

    async fn load(&self, seq: u64) -> R<QuiltRow> {
        let c = self.app.db.get().await.map_err(s)?;
        let r = c
            .query_one(
                "SELECT * FROM quilts WHERE quilt_seq = $1",
                &[&(seq as i64)],
            )
            .await
            .map_err(s)?;
        Ok(QuiltRow {
            quilt_seq: seq,
            salt: r
                .get::<_, &[u8]>("salt")
                .try_into()
                .map_err(|_| "salt is 16 bytes")?,
            frozen_at_ms: r.get::<_, i64>("frozen_at_ms") as u64,
            dir_buckets: r.get::<_, i32>("dir_buckets") as u16,
            prev_blob_id: r.get::<_, Option<&[u8]>>("prev_blob_id").map(arr32),
            first_received_ms: r
                .get::<_, Option<i64>>("first_received_ms")
                .map(|v| v as u64),
            last_received_ms: r
                .get::<_, Option<i64>>("last_received_ms")
                .map(|v| v as u64),
            message_count: r.get::<_, Option<i32>>("message_count").map(|v| v as u32),
            filter: r.get("filter"),
            blob_id: r.get::<_, Option<&[u8]>>("blob_id").map(arr32),
            blob_object_id: r.get::<_, Option<&[u8]>>("blob_object_id").map(arr32),
            announce_digest: r.get("announce_digest"),
            tx_digest: r.get("tx_digest"),
        })
    }

    // ---------- planning and freezing ----------

    /// The directory's patches if one is due (spec 5.11): an interval after
    /// the last one (or the first quilt), and only if a quilt has been
    /// sealed since.
    async fn directory_due(
        &self,
        c: &impl GenericClient,
        now: u64,
    ) -> R<Option<Vec<(String, Vec<u8>)>>> {
        let last_dir = c
            .query_opt("SELECT quilt_seq, frozen_at_ms FROM quilts WHERE dir_buckets > 0 ORDER BY quilt_seq DESC LIMIT 1", &[])
            .await
            .map_err(s)?
            .map(|r| (r.get::<_, i64>(0), r.get::<_, i64>(1)));
        let r = c
            .query_one(
                "SELECT max(quilt_seq), min(frozen_at_ms) FROM quilts WHERE state = 'done'",
                &[],
            )
            .await
            .map_err(s)?;
        let (newest_done, first_frozen): (Option<i64>, Option<i64>) = (r.get(0), r.get(1));
        let Some(newest_done) = newest_done else {
            return Ok(None);
        };
        let (after_seq, since) = match last_dir {
            Some((seq, at)) => (seq, at),
            None => (0, first_frozen.unwrap_or(0)),
        };
        let interval = self.app.cfg.directory_interval.as_millis() as i64;
        if newest_done <= after_seq || (now as i64) < since + interval {
            return Ok(None);
        }
        let next_seq = self.next_seq(c).await?.0;
        let patches = self
            .directory_patches(c, next_seq, self.app.cfg.raw.gateway.dir_buckets)
            .await?;
        Ok((!patches.is_empty()).then_some(patches))
    }

    /// The next quilt's seq and its `prev_blob_id`.
    async fn next_seq(&self, c: &impl GenericClient) -> R<(u64, Option<BlobId>)> {
        let last = c
            .query_opt(
                "SELECT quilt_seq, blob_id FROM quilts ORDER BY quilt_seq DESC LIMIT 1",
                &[],
            )
            .await
            .map_err(s)?;
        Ok(match last {
            Some(r) => {
                let prev = r
                    .get::<_, Option<&[u8]>>(1)
                    .map(arr32)
                    .ok_or("the previous quilt has no blob ID yet")?;
                (r.get::<_, i64>(0) as u64 + 1, Some(prev))
            }
            None => (self.base.quilt_seq + 1, self.base.head),
        })
    }

    async fn maybe_freeze(&mut self) -> R<bool> {
        let now = now_ms();
        let c = self.app.db.get().await.map_err(s)?;
        // Accept order (5.6). Far more than one quilt's worth: scanning stops
        // when the quilt is full.
        let cands = c
            .query(
                "SELECT msg_id, thread_id, term, length(record)::bigint, chunk_sizes, tags, received_at_ms \
                 FROM messages WHERE quilt_seq IS NULL ORDER BY feed_id LIMIT 200000",
                &[],
            )
            .await
            .map_err(s)?;
        let dir = self.directory_due(&*c, now).await?;
        drop(c);
        if cands.is_empty() && dir.is_none() {
            return Ok(false);
        }
        let max_bytes = self.app.cfg.raw.gateway.max_quilt_bytes;
        let dir_sizes: Vec<(String, u64)> = dir
            .iter()
            .flatten()
            .map(|(n, b)| (n.clone(), b.len() as u64))
            .collect();
        let dir_bytes: u64 = dir_sizes.iter().map(|(_, l)| l).sum();

        // A directory bigger than max_quilt_bytes gets a quilt of its own (5.11).
        if dir.is_some() && dir_bytes > max_bytes {
            return self.freeze(&[], true).await.map(|_| true);
        }

        let mut selected: Vec<MsgId> = Vec::new();
        // Per selected bundle: its message record's length, and its chunks.
        let mut lens: Vec<u64> = Vec::new();
        let mut chunk_patches: Vec<(usize, String, u64)> = Vec::new();
        let mut entries: BTreeMap<(Address, u32), u64> = BTreeMap::new();
        let mut tags: HashSet<[u8; 32]> = HashSet::new();
        let mut bytes = 0u64;
        let mut full = false;
        let mut oldest = u64::MAX;
        for r in &cands {
            let msg_id: MsgId = r
                .get::<_, &[u8]>(0)
                .try_into()
                .map_err(|_| "msg_id is 16 bytes")?;
            let thread = arr32(r.get::<_, &[u8]>(1));
            let term = r.get::<_, i64>(2) as u32;
            let record_len = r.get::<_, i64>(3) as u64;
            let chunk_sizes: Vec<u64> = r
                .get::<_, &[u8]>(4)
                .chunks(4)
                .map(|b| u32::from_le_bytes(b.try_into().unwrap_or([0; 4])) as u64)
                .collect();
            let msg_tags: Vec<[u8; 32]> = r.get::<_, &[u8]>(5).chunks(32).map(arr32).collect();
            oldest = oldest.min(r.get::<_, i64>(6) as u64);
            let bundle = record_len + chunk_sizes.iter().sum::<u64>();
            if bundle > max_bytes {
                // Sealed on its own straight away. If the filling quilt holds
                // its thread, that quilt closes first, so the thread's run of
                // seq stays in order; otherwise it stays open (5.6, 7.3).
                if !entries.keys().any(|(t, _)| *t == thread) {
                    tracing::info!(
                        msg_id = b64url(&msg_id),
                        bytes = bundle,
                        "oversize bundle: sealing it in its own quilt"
                    );
                    return self.freeze(&[msg_id], false).await.map(|_| true);
                }
                full = true;
                break;
            }
            let new_tags = msg_tags
                .iter()
                .collect::<HashSet<_>>()
                .into_iter()
                .filter(|t| !tags.contains(*t))
                .count();
            if bytes + bundle > max_bytes || tags.len() + new_tags > MAX_FILTER_TAGS {
                full = true;
                break;
            }
            bytes += bundle;
            tags.extend(msg_tags);
            *entries.entry((thread, term)).or_default() += 1;
            let k = selected.len();
            chunk_patches.extend(
                chunk_sizes
                    .iter()
                    .enumerate()
                    .map(|(i, sz)| (k, chunk_patch_name(&msg_id, i as u16), *sz)),
            );
            lens.push(record_len);
            selected.push(msg_id);
        }
        let timed_out = oldest != u64::MAX
            && now >= oldest.saturating_add(self.app.cfg.max_wait.as_millis() as u64);
        if !(full || timed_out || dir.is_some()) {
            return Ok(false);
        }
        if selected.is_empty() && dir.is_none() {
            return Ok(false);
        }

        // The spec's limits are bytes and tags; the grid has its own (666
        // patches, 10 index columns). Only many small chunks could break it:
        // then seal the longest prefix that fits, and the rest starts the
        // next quilt. The meta estimate for everything bounds any prefix.
        let meta = meta_len(entries.values().copied(), tags.len());
        let fits = |n: usize| {
            let mut others: Vec<(&str, u64)> = chunk_patches
                .iter()
                .filter(|(k, _, _)| *k < n)
                .map(|(_, name, l)| (name.as_str(), *l))
                .collect();
            others.extend(dir_sizes.iter().map(|(name, l)| (name.as_str(), *l)));
            others.push((META_PATCH, meta));
            pack_and_plan(&self.grid, &lens[..n], &others).is_some()
        };
        if !fits(selected.len()) {
            let (mut lo, mut hi) = (0usize, selected.len());
            while lo + 1 < hi {
                let mid = (lo + hi) / 2;
                if fits(mid) {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            if lo == 0 && !selected.is_empty() {
                return Err(format!(
                    "bundle {} doesn't fit a quilt's grid",
                    b64url(&selected[0])
                ));
            }
            tracing::info!(
                quilt_seq = self.base.quilt_seq + 1,
                kept = lo,
                of = selected.len(),
                "quilt would pass the grid's patch limit; sealing a prefix"
            );
            selected.truncate(lo);
        }
        self.freeze(&selected, dir.is_some()).await.map(|_| true)
    }

    async fn freeze(&self, ids: &[MsgId], with_directory: bool) -> R<()> {
        let mut c = self.app.db.get().await.map_err(s)?;
        let tx = c.transaction().await.map_err(s)?;
        let (seq, prev) = self.next_seq(&tx).await?;
        let mut salt = [0u8; 16];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut salt)
            .map_err(|_| "no randomness")?;
        let buckets = if with_directory {
            self.app.cfg.raw.gateway.dir_buckets as i32
        } else {
            0
        };
        tx.execute(
            "INSERT INTO quilts (quilt_seq, state, salt, frozen_at_ms, dir_buckets, prev_blob_id) VALUES ($1, 'frozen', $2, $3, $4, $5)",
            &[&(seq as i64), &&salt[..], &(now_ms() as i64), &buckets, &prev.as_ref().map(|p| &p[..])],
        )
        .await
        .map_err(s)?;
        let id_refs: Vec<&[u8]> = ids.iter().map(|i| &i[..]).collect();
        let n = tx
            .execute(
                "UPDATE messages SET quilt_seq = $1 WHERE msg_id = ANY($2) AND quilt_seq IS NULL",
                &[&(seq as i64), &id_refs],
            )
            .await
            .map_err(s)?;
        if n as usize != ids.len() {
            return Err(format!("froze {n} of {} messages; retrying", ids.len()));
        }
        tx.commit().await.map_err(s)?;
        tracing::info!(
            quilt_seq = seq,
            messages = ids.len(),
            directory = with_directory,
            "froze quilt"
        );
        Ok(())
    }

    // ---------- building ----------

    async fn directory_patches(
        &self,
        c: &impl GenericClient,
        quilt_seq: u64,
        buckets: u16,
    ) -> R<Vec<(String, Vec<u8>)>> {
        let rows = c
            .query("SELECT thread_id, term, last_seq, last_blob_id, last_quilt_seq FROM directory ORDER BY thread_id", &[])
            .await
            .map_err(s)?;
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        let prev_directory = c
            .query_opt(
                "SELECT blob_id FROM quilts WHERE dir_buckets > 0 AND quilt_seq < $1 AND blob_id IS NOT NULL ORDER BY quilt_seq DESC LIMIT 1",
                &[&(quilt_seq as i64)],
            )
            .await
            .map_err(s)?
            .map(|r| arr32(r.get::<_, &[u8]>(0)))
            .or(self.base.directory);
        let mut by_bucket: Vec<Vec<DirectoryEntry>> = vec![Vec::new(); buckets as usize];
        for r in &rows {
            let thread_id = arr32(r.get::<_, &[u8]>(0));
            by_bucket[bucket_of(&thread_id, buckets) as usize].push(DirectoryEntry {
                thread_id,
                last_blob_id: arr32(r.get::<_, &[u8]>(3)),
                last_quilt_seq: r.get::<_, i64>(4) as u64,
                term: r.get::<_, i64>(1) as u32,
                last_seq: r.get::<_, i64>(2) as u64,
                ext: vec![],
            });
        }
        Ok(by_bucket
            .into_iter()
            .enumerate()
            .map(|(b, threads)| {
                let d = Directory {
                    link: DirectoryLink {
                        gateway: self.app.cfg.gateway_id,
                        bucket: b as u16,
                        bucket_count: buckets,
                        as_of_quilt_seq: quilt_seq - 1,
                        prev_directory,
                        threads,
                    },
                    ext: vec![],
                };
                (dir_patch_name(b as u16), dir_record(&d))
            })
            .collect())
    }

    async fn build(&self, q: &QuiltRow) -> R<Built> {
        let c = self.app.db.get().await.map_err(s)?;
        let seq = q.quilt_seq as i64;
        // Accept order: packs follow it (5.6).
        let msgs = c
            .query(
                "SELECT msg_id, thread_id, term, seq, received_at_ms, record, tags FROM messages WHERE quilt_seq = $1 ORDER BY feed_id",
                &[&seq],
            )
            .await
            .map_err(s)?;
        let chunks = c
            .query(
                "SELECT c.msg_id, c.idx, c.record FROM chunks c JOIN messages m ON m.msg_id = c.msg_id WHERE m.quilt_seq = $1 ORDER BY c.msg_id, c.idx",
                &[&seq],
            )
            .await
            .map_err(s)?;
        let thread_ids: Vec<&[u8]> = msgs
            .iter()
            .map(|r| r.get::<_, &[u8]>(1))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let prevs: HashMap<Address, BlobId> = c
            .query(
                "SELECT thread_id, last_blob_id FROM directory WHERE thread_id = ANY($1)",
                &[&thread_ids],
            )
            .await
            .map_err(s)?
            .iter()
            .map(|r| (arr32(r.get::<_, &[u8]>(0)), arr32(r.get::<_, &[u8]>(1))))
            .collect();

        // Thread entries list each thread's messages in seq order; `order`
        // remembers each one's place in accept order, for its slot.
        let mut records: Vec<&[u8]> = Vec::with_capacity(msgs.len());
        let mut by_thread: BTreeMap<(Address, u32), Vec<ThreadMsg>> = BTreeMap::new();
        let mut all_tags: Vec<[u8; 32]> = Vec::new();
        let (mut first, mut last) = (u64::MAX, 0u64);
        for (k, r) in msgs.iter().enumerate() {
            let msg_id: MsgId = r
                .get::<_, &[u8]>(0)
                .try_into()
                .map_err(|_| "msg_id is 16 bytes")?;
            let received = r.get::<_, i64>(4) as u64;
            first = first.min(received);
            last = last.max(received);
            all_tags.extend(r.get::<_, &[u8]>(6).chunks(32).map(arr32));
            by_thread
                .entry((arr32(r.get::<_, &[u8]>(1)), r.get::<_, i64>(2) as u32))
                .or_default()
                .push((r.get::<_, i64>(3) as u64, msg_id, k));
            records.push(r.get::<_, &[u8]>(5));
        }
        if msgs.is_empty() {
            first = q.frozen_at_ms;
            last = q.frozen_at_ms;
        }
        let mut chunk_patches = Vec::with_capacity(chunks.len());
        let mut chunk_names = Vec::with_capacity(chunks.len());
        for r in &chunks {
            let msg_id: MsgId = r
                .get::<_, &[u8]>(0)
                .try_into()
                .map_err(|_| "msg_id is 16 bytes")?;
            let idx = r.get::<_, i32>(1);
            let name = chunk_patch_name(&msg_id, idx as u16);
            chunk_patches.push((name.clone(), r.get::<_, Vec<u8>>(2)));
            chunk_names.push((msg_id, idx, name));
        }
        let dir_patches = if q.dir_buckets > 0 {
            self.directory_patches(&*c, q.quilt_seq, q.dir_buckets)
                .await?
        } else {
            Vec::new()
        };

        let filter = bloom::build(all_tags, q.salt, bloom::DEFAULT_K).to_bcs();
        let mut meta = QuiltMeta {
            link: QuiltMetaLink {
                gateway: self.app.cfg.gateway_id,
                quilt_seq: q.quilt_seq,
                prev_blob_id: q.prev_blob_id,
                first_received_ms: first,
                last_received_ms: last,
                message_count: msgs.len() as u32,
                threads: by_thread
                    .iter()
                    .map(|((thread_id, term), ms)| ThreadEntry {
                        thread_id: *thread_id,
                        prev_blob_id: prevs.get(thread_id).copied(),
                        term: *term,
                        first_seq: ms[0].0,
                        last_seq: ms[ms.len() - 1].0,
                        msg_ids: ms.iter().map(|m| m.1).collect(),
                        // Filled in after packing; a slot's size is fixed,
                        // so the meta's length is already final.
                        slots: vec![Slot { pack: 0, index: 0 }; ms.len()],
                        ext: vec![],
                    })
                    .collect(),
            },
            filter: Filter {
                kind: known::FILTER_BLOOM.into(),
                data: filter.clone(),
            },
            ext: vec![],
        };
        let meta_len = meta_record(&meta).len() as u64;

        let lens: Vec<u64> = records.iter().map(|r| r.len() as u64).collect();
        let mut others: Vec<(&str, u64)> = chunk_patches
            .iter()
            .map(|(n, b)| (n.as_str(), b.len() as u64))
            .collect();
        others.extend(
            dir_patches
                .iter()
                .map(|(n, b)| (n.as_str(), b.len() as u64)),
        );
        others.push((META_PATCH, meta_len));
        let (packs, plan) = pack_and_plan(&self.grid, &lens, &others)
            .ok_or_else(|| format!("quilt {} doesn't fit the grid", q.quilt_seq))?;
        let slot_of = planner::slots(&packs);

        for (e, ms) in meta.link.threads.iter_mut().zip(by_thread.values()) {
            e.slots = ms.iter().map(|m| slot_of[m.2]).collect();
        }
        let mut patches: Vec<(String, Vec<u8>)> = packs
            .iter()
            .enumerate()
            .map(|(i, range)| {
                (
                    pack_name(i as u16),
                    pack_record(&MessagePack {
                        messages: records[range.clone()].iter().map(|r| r.to_vec()).collect(),
                    }),
                )
            })
            .collect();
        patches.extend(chunk_patches);
        let meta_bytes = meta_record(&meta);
        debug_assert_eq!(meta_bytes.len() as u64, meta_len);
        patches.push((META_PATCH.to_string(), meta_bytes));
        patches.extend(dir_patches);

        let messages = msgs
            .iter()
            .enumerate()
            .map(|(k, r)| {
                let id: MsgId = r.get::<_, &[u8]>(0).try_into().unwrap_or([0; 16]);
                (id, slot_of[k])
            })
            .collect();
        Ok(Built {
            patches,
            messages,
            chunks: chunk_names,
            first_received_ms: first,
            last_received_ms: last,
            message_count: msgs.len() as u32,
            filter,
            plan,
        })
    }

    // ---------- states ----------

    async fn store(&self, seq: u64) -> R<()> {
        let q = self.load(seq).await?;
        let built = self.build(&q).await?;
        let p = &built.plan;
        tracing::info!(
            quilt_seq = seq,
            messages = built.message_count,
            patches = built.patches.len(),
            symbol_size = p.symbol_size,
            units = p.units,
            "storing quilt"
        );
        // In localnet mode the bytes go to Walrus testnet, whose Blob object
        // would be no use here: the publisher keeps it.
        let send_to = self
            .chain
            .as_ref()
            .filter(|_| !self.app.cfg.mock_blobs())
            .map(|c| c.address());
        let stored = self
            .publisher
            .store_quilt(
                &built.patches,
                self.app.cfg.raw.gateway.retention_epochs,
                send_to.as_ref(),
            )
            .await
            .map_err(|e| format!("storing quilt {seq}: {e}"))?;
        let blob_object = match (stored.blob_object_id, &self.chain) {
            (_, Some(chain)) if self.app.cfg.mock_blobs() => {
                let walrus = &self.app.cfg.walrus_package_id;
                // After a crash the mint may already have happened.
                match chain
                    .find_owned_blob(walrus, &stored.blob_id)
                    .await
                    .map_err(s)?
                {
                    Some(id) => Some(id),
                    None => {
                        let size = stored.size.unwrap_or_else(|| {
                            built.patches.iter().map(|(_, b)| b.len() as u64).sum()
                        });
                        let id = chain
                            .mint_mock_blob(walrus, &stored.blob_id, size, stored.end_epoch)
                            .await
                            .map_err(s)?;
                        tracing::info!(
                            quilt_seq = seq,
                            blob_object = hex0x(&id),
                            "minted a mock Blob on the local chain"
                        );
                        Some(id)
                    }
                }
            }
            (Some(id), _) => Some(id),
            (None, Some(chain)) => Some(
                chain
                    .find_owned_blob(&self.app.cfg.walrus_package_id, &stored.blob_id)
                    .await
                    .map_err(s)?
                    .ok_or_else(|| {
                        format!(
                            "Walrus already had blob {}, and the sealer owns no Blob object for it",
                            stored.blob_id_text
                        )
                    })?,
            ),
            (None, None) => None,
        };
        let ids: HashMap<&str, &str> = stored
            .patches
            .iter()
            .map(|(n, id)| (n.as_str(), id.as_str()))
            .collect();
        let pid = |name: &str| {
            ids.get(name)
                .map(|s| s.to_string())
                .ok_or_else(|| format!("the publisher returned no patch ID for {name}"))
        };
        // A message's patch is its pack's; its slot says where in the pack.
        let msg_ids: Vec<&[u8]> = built.messages.iter().map(|(m, _)| &m[..]).collect();
        let msg_pids: Vec<String> = built
            .messages
            .iter()
            .map(|(_, slot)| pid(&pack_name(slot.pack)))
            .collect::<R<_>>()?;
        let slot_packs: Vec<i32> = built
            .messages
            .iter()
            .map(|(_, slot)| slot.pack as i32)
            .collect();
        let slot_idx: Vec<i32> = built
            .messages
            .iter()
            .map(|(_, slot)| slot.index as i32)
            .collect();
        let chunk_ids: Vec<&[u8]> = built.chunks.iter().map(|(m, _, _)| &m[..]).collect();
        let chunk_idx: Vec<i32> = built.chunks.iter().map(|(_, i, _)| *i).collect();
        let chunk_pids: Vec<String> = built
            .chunks
            .iter()
            .map(|(_, _, n)| pid(n))
            .collect::<R<_>>()?;

        let mut c = self.app.db.get().await.map_err(s)?;
        let tx = c.transaction().await.map_err(s)?;
        tx.execute(
            "UPDATE messages m SET quilt_patch_id = u.pid, slot_pack = u.pack, slot_index = u.idx \
             FROM unnest($1::bytea[], $2::text[], $3::int[], $4::int[]) AS u(id, pid, pack, idx) WHERE m.msg_id = u.id",
            &[&msg_ids, &msg_pids, &slot_packs, &slot_idx],
        )
        .await
        .map_err(s)?;
        tx.execute(
            "UPDATE chunks c SET quilt_patch_id = u.pid FROM unnest($1::bytea[], $2::int[], $3::text[]) AS u(id, idx, pid) WHERE c.msg_id = u.id AND c.idx = u.idx",
            &[&chunk_ids, &chunk_idx, &chunk_pids],
        )
        .await
        .map_err(s)?;
        tx.execute(
            "UPDATE quilts SET state = 'stored', blob_id = $2, blob_id_text = $3, blob_object_id = $4, end_epoch = $5, \
             first_received_ms = $6, last_received_ms = $7, message_count = $8, filter = $9 WHERE quilt_seq = $1 AND state = 'frozen'",
            &[
                &(seq as i64),
                &&stored.blob_id[..],
                &stored.blob_id_text,
                &blob_object.as_ref().map(|b| &b[..]),
                &(stored.end_epoch as i64),
                &(built.first_received_ms as i64),
                &(built.last_received_ms as i64),
                &(built.message_count as i32),
                &built.filter,
            ],
        )
        .await
        .map_err(s)?;
        tx.commit().await.map_err(s)?;
        tracing::info!(
            quilt_seq = seq,
            blob_id = stored.blob_id_text,
            end_epoch = stored.end_epoch,
            "stored quilt"
        );
        Ok(())
    }

    async fn set_announced(&self, seq: u64, digest: Option<&str>, ev: SealedEvent) -> R<()> {
        let c = self.app.db.get().await.map_err(s)?;
        let n = |v: Option<u64>| v.map(|v| v as i64);
        c.execute(
            "UPDATE quilts SET state = 'announced', tx_digest = $2, package_version = $3, announced_at_ms = $4 WHERE quilt_seq = $1 AND state = 'stored'",
            &[&(seq as i64), &digest, &n(ev.package_version), &n(ev.announced_at_ms)],
        )
        .await
        .map_err(s)?;
        Ok(())
    }

    async fn announce(&self, seq: u64) -> R<()> {
        let Some(chain) = &self.chain else {
            return self.set_announced(seq, None, SealedEvent::default()).await;
        };
        let q = self.load(seq).await?;
        let blob_id = q.blob_id.ok_or("stored quilt has no blob ID")?;
        let blob_obj = q.blob_object_id.ok_or("stored quilt has no Blob object")?;
        let gw = self.app.cfg.gateway_id;

        // The publisher certifies and then transfers the Blob; wait until
        // both are visible.
        let deadline = Instant::now() + Duration::from_secs(600);
        loop {
            match chain.read_blob(&blob_obj).await.map_err(s)? {
                Some((b, owner))
                    if owner == Owner::Address(chain.address()) && b.certified_epoch.is_some() =>
                {
                    if b.blob_id != blob_id {
                        return Err(format!("Blob {} holds another blob ID", hex0x(&blob_obj)));
                    }
                    if b.deletable {
                        return Err(format!(
                            "Blob {} is deletable; announce refuses it",
                            hex0x(&blob_obj)
                        ));
                    }
                    break;
                }
                _ if Instant::now() > deadline => {
                    return Err(format!(
                        "Blob {} isn't certified and owned by the sealer after 10 minutes",
                        hex0x(&blob_obj)
                    ))
                }
                _ => tokio::time::sleep(Duration::from_secs(3)).await,
            }
        }

        // A crash after submitting leaves the cap already moved.
        let cap = chain.read_cap(&gw).await.map_err(s)?;
        if cap.quilt_seq >= seq {
            if cap.quilt_seq == seq && cap.head == Some(blob_id) {
                tracing::info!(quilt_seq = seq, "already announced");
                let digest = q.announce_digest.as_deref().or(q.tx_digest.as_deref());
                let ev = match digest {
                    Some(d) => self
                        .app
                        .sui
                        .transaction_events(d)
                        .await
                        .map_err(s)?
                        .and_then(|e| quilt_sealed(&e, &self.app.cfg.original_package_id)),
                    None => None,
                };
                if ev.is_none() {
                    tracing::warn!(quilt_seq = seq, "no QuiltSealed event found for the announcement; summaries will lack announced_at_ms");
                }
                return self
                    .set_announced(seq, digest, ev.unwrap_or_default())
                    .await;
            }
            return Err(format!(
                "the cap is at quilt_seq {} with another head; quilt {seq} can't be announced",
                cap.quilt_seq
            ));
        }
        // announce aborts if last_received_ms is after the Sui clock (v0.5).
        // Our clock and Sui's agree to well under a second; leave margin.
        let last = q.last_received_ms.unwrap_or(q.frozen_at_ms);
        let wait = (last + 5_000).saturating_sub(now_ms());
        if wait > 0 {
            tokio::time::sleep(Duration::from_millis(wait)).await;
        }
        let a = Announce {
            quilt_seq: seq,
            prev_blob_id: q.prev_blob_id,
            dir_buckets: q.dir_buckets,
            meta_version: 1,
            first_received_ms: q.first_received_ms.unwrap_or(q.frozen_at_ms),
            last_received_ms: q.last_received_ms.unwrap_or(q.frozen_at_ms),
            message_count: q.message_count.unwrap_or(0),
            filter_type: known::FILTER_BLOOM.into(),
            filter: q.filter.clone().unwrap_or_default(),
            ext: vec![0],
        };
        let ptb = chain.announce_ptb(&gw, &blob_obj, &a).await.map_err(s)?;
        let prepared = chain.prepare(ptb).await.map_err(s)?;
        {
            let c = self.app.db.get().await.map_err(s)?;
            c.execute(
                "UPDATE quilts SET announce_digest = $2 WHERE quilt_seq = $1",
                &[&(seq as i64), &prepared.digest],
            )
            .await
            .map_err(s)?;
        }
        let out = chain
            .submit(&prepared)
            .await
            .map_err(|e| format!("announcing quilt {seq}: {e}"))?;
        let ev =
            quilt_sealed(&out.events, &self.app.cfg.original_package_id).unwrap_or_else(|| {
                tracing::warn!(
                    quilt_seq = seq,
                    tx = out.digest,
                    "announce returned no QuiltSealed event; summaries will lack announced_at_ms"
                );
                SealedEvent::default()
            });
        tracing::info!(
            quilt_seq = seq,
            tx = out.digest,
            announced_at_ms = ev.announced_at_ms,
            "announced quilt"
        );
        self.set_announced(seq, Some(&out.digest), ev).await
    }

    /// Burns the Blob objects of quilts whose storage has expired, for the
    /// SUI deposit (spec 7.3). A Blob past `end_epoch` holds no data, and
    /// the chain of quilts doesn't depend on it.
    async fn burn_expired(&self) -> R<()> {
        let Some(chain) = &self.chain else {
            return Ok(());
        };
        let Some(system) = self
            .app
            .cfg
            .walrus_system_id
            .filter(|_| !self.app.cfg.mock_blobs())
        else {
            return Ok(());
        };
        let (epoch, walrus) = self.app.sui.walrus_state(&system).await.map_err(s)?;
        let rows = {
            let c = self.app.db.get().await.map_err(s)?;
            c.query(
                "SELECT quilt_seq, blob_object_id FROM quilts WHERE state = 'done' AND blob_object_id IS NOT NULL \
                 AND blob_burned_at_ms IS NULL AND end_epoch <= $1 ORDER BY quilt_seq LIMIT 100",
                &[&(epoch as i64)],
            )
            .await
            .map_err(s)?
        };
        for r in rows {
            let seq = r.get::<_, i64>(0);
            let id = arr32(r.get::<_, &[u8]>(1));
            let digest = match chain.read_blob(&id).await.map_err(s)? {
                // Already gone: burned by a run that crashed before recording it.
                None => None,
                Some((_, owner)) if owner != Owner::Address(chain.address()) => {
                    tracing::warn!(
                        quilt_seq = seq,
                        blob = hex0x(&id),
                        "expired Blob isn't the sealer's ({owner:?}); move it here to burn it"
                    );
                    continue;
                }
                Some(_) => Some(
                    chain
                        .burn_blob(&walrus, &id)
                        .await
                        .map_err(|e| format!("burning quilt {seq}'s Blob: {e}"))?,
                ),
            };
            let c = self.app.db.get().await.map_err(s)?;
            c.execute(
                "UPDATE quilts SET blob_burned_at_ms = $2, burn_digest = $3 WHERE quilt_seq = $1",
                &[&seq, &(now_ms() as i64), &digest],
            )
            .await
            .map_err(s)?;
            tracing::info!(quilt_seq = seq, tx = digest, "burned expired Blob");
        }
        Ok(())
    }

    /// Updates the directory table and publishes `sealed` and `quilt` items.
    async fn finish(&self, seq: u64) -> R<()> {
        let q = self.load(seq).await?;
        let now = now_ms();
        let gw = self.app.cfg.gateway_id;
        let mut c = self.app.db.get().await.map_err(s)?;
        let tx = c.transaction().await.map_err(s)?;
        let blob_text: Option<String> = tx
            .query_one(
                "SELECT blob_id_text FROM quilts WHERE quilt_seq = $1",
                &[&(seq as i64)],
            )
            .await
            .map_err(s)?
            .get(0);
        let blob_text = blob_text.ok_or("announced quilt has no blob ID")?;
        let blob_id = q.blob_id.ok_or("announced quilt has no blob ID")?;
        let msgs = tx
            .query(
                "SELECT msg_id, thread_id, term, seq, quilt_patch_id, slot_pack, slot_index FROM messages WHERE quilt_seq = $1 ORDER BY thread_id, term, seq",
                &[&(seq as i64)],
            )
            .await
            .map_err(s)?;
        let mut per_thread: BTreeMap<Address, Vec<serde_json::Value>> = BTreeMap::new();
        let mut last_pos: BTreeMap<Address, Position> = BTreeMap::new();
        for r in &msgs {
            let thread = arr32(r.get::<_, &[u8]>(1));
            let pos = Position {
                term: r.get::<_, i64>(2) as u32,
                seq: r.get::<_, i64>(3) as u64,
            };
            per_thread.entry(thread).or_default().push(json!({
                "msg_id": b64url(r.get::<_, &[u8]>(0)),
                "position": pos.to_string(),
                "quilt_patch_id": r.get::<_, Option<&str>>(4),
                "slot": crate::api::slot_json(r.get(5), r.get(6)),
            }));
            last_pos.insert(thread, pos);
        }
        for (thread, pos) in &last_pos {
            tx.execute(
                "INSERT INTO directory (thread_id, term, last_seq, last_blob_id, last_quilt_seq) VALUES ($1, $2, $3, $4, $5) \
                 ON CONFLICT (thread_id) DO UPDATE SET term = EXCLUDED.term, last_seq = EXCLUDED.last_seq, \
                 last_blob_id = EXCLUDED.last_blob_id, last_quilt_seq = EXCLUDED.last_quilt_seq",
                &[&&thread[..], &(pos.term as i64), &(pos.seq as i64), &&blob_id[..], &(seq as i64)],
            )
            .await
            .map_err(s)?;
        }
        tx.execute(
            "UPDATE quilts SET state = 'done', done_at_ms = $2 WHERE quilt_seq = $1",
            &[&(seq as i64), &(now as i64)],
        )
        .await
        .map_err(s)?;
        let summary_row = tx
            .query_one(
                &format!("SELECT {QUILT_COLS} FROM quilts WHERE quilt_seq = $1"),
                &[&(seq as i64)],
            )
            .await
            .map_err(s)?;
        let mut items: Vec<crate::feed::NewItem> = per_thread
            .into_iter()
            .map(|(thread, messages)| {
                let mut data = json!({ "blob_id": blob_text, "messages": messages });
                if let Some(d) = &q.tx_digest {
                    data["tx_digest"] = d.clone().into();
                }
                crate::feed::NewItem {
                    subject: subjects::thread_sealed(&gw, &thread),
                    thread_id: Some(thread),
                    data,
                }
            })
            .collect();
        items.push(crate::feed::NewItem {
            subject: subjects::quilt(&gw),
            thread_id: None,
            data: quilt_summary(&self.app, &summary_row),
        });
        crate::feed::append(&tx, &items, now).await.map_err(s)?;
        tx.commit().await.map_err(s)?;

        let m = &self.app.metrics;
        m.quilts_sealed.fetch_add(1, Ordering::Relaxed);
        m.quilt_messages
            .fetch_add(msgs.len() as u64, Ordering::Relaxed);
        m.last_seal_ms
            .store(now.saturating_sub(q.frozen_at_ms), Ordering::Relaxed);
        self.app.hub.wake.notify_one();
        tracing::info!(
            quilt_seq = seq,
            messages = msgs.len(),
            blob_id = blob_text,
            "quilt done"
        );
        Ok(())
    }
}

/// Drops data the gateway no longer needs to serve: chunk bodies an hour
/// after their quilt is done (readers get them from Walrus), and sealed
/// messages `message_retention` after their quilt is done.
pub async fn prune(app: &AppState) -> Result<(), tokio_postgres::Error> {
    let now = now_ms() as i64;
    let c = app.db.get().await?;
    c.execute(
        "DELETE FROM chunks c USING messages m, quilts q WHERE c.msg_id = m.msg_id AND m.quilt_seq = q.quilt_seq \
         AND q.state = 'done' AND q.done_at_ms < $1",
        &[&(now - 3_600_000)],
    )
    .await?;
    // msg_ids are remembered at least 7 days after sealing, so a late
    // resend still gets `duplicate` (spec 7.2); config enforces the minimum.
    let cutoff = now - app.cfg.message_retention.as_millis() as i64;
    c.execute(
        "DELETE FROM messages m USING quilts q WHERE m.quilt_seq = q.quilt_seq AND q.state = 'done' AND q.done_at_ms < $1",
        &[&cutoff],
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use voidwire_msg_protocol::BlobId;

    #[test]
    fn meta_len_bounds_the_real_record() {
        for (threads, per, ntags) in [
            (0usize, 0u64, 0usize),
            (1, 1, 2),
            (3, 7, 40),
            (100, 6, 650),
            (1, 200, 9100),
        ] {
            let entries: Vec<ThreadEntry> = (0..threads)
                .map(|i| ThreadEntry {
                    thread_id: [i as u8; 32],
                    prev_blob_id: Some([1; 32]),
                    term: 0,
                    first_seq: 1,
                    last_seq: per,
                    msg_ids: vec![[2; 16]; per as usize],
                    slots: vec![Slot { pack: 1, index: 2 }; per as usize],
                    ext: vec![],
                })
                .collect();
            let tags: Vec<[u8; 32]> = (0..ntags).map(|i| blake(i as u64)).collect();
            let prev: Option<BlobId> = Some([3; 32]);
            let meta = QuiltMeta {
                link: QuiltMetaLink {
                    gateway: [4; 32],
                    quilt_seq: 9,
                    prev_blob_id: prev,
                    first_received_ms: 1,
                    last_received_ms: 2,
                    message_count: (threads as u64 * per) as u32,
                    threads: entries,
                },
                filter: Filter {
                    kind: "bloom".into(),
                    data: bloom::build(tags, [5; 16], 12).to_bcs(),
                },
                ext: vec![],
            };
            let real = meta_record(&meta).len() as u64;
            let est = meta_len(std::iter::repeat_n(per, threads), ntags);
            assert!(
                est >= real && est <= real + 8,
                "threads {threads} per {per} tags {ntags}: estimate {est}, real {real}"
            );
        }
    }

    fn blake(i: u64) -> [u8; 32] {
        voidwire_msg_protocol::hash::blake2b256(&[&i.to_le_bytes()])
    }
}
