//! Postgres through tokio-postgres, with a small pool: idle clients in a
//! stack, a semaphore for the limit, reconnect on checkout if a client died.

use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_postgres::{Client, NoTls};
use voidwire_msg_protocol::encoding::hex0x;
use voidwire_msg_protocol::Address;

#[derive(Clone)]
pub struct Db {
    inner: Arc<Inner>,
}

struct Inner {
    url: String,
    idle: Mutex<Vec<Client>>,
    permits: Arc<Semaphore>,
}

pub struct Conn {
    client: Option<Client>,
    db: Db,
    _permit: OwnedSemaphorePermit,
}

impl Deref for Conn {
    type Target = Client;
    fn deref(&self) -> &Client {
        self.client.as_ref().unwrap()
    }
}
impl DerefMut for Conn {
    fn deref_mut(&mut self) -> &mut Client {
        self.client.as_mut().unwrap()
    }
}
impl Drop for Conn {
    fn drop(&mut self) {
        if let Some(c) = self.client.take() {
            if !c.is_closed() {
                self.db.inner.idle.lock().unwrap().push(c);
            }
        }
    }
}

pub async fn connect(url: &str) -> Result<Client, tokio_postgres::Error> {
    let (client, conn) = tokio_postgres::connect(url, NoTls).await?;
    tokio::spawn(async move {
        if let Err(e) = conn.await {
            tracing::warn!("postgres connection closed: {e}");
        }
    });
    Ok(client)
}

impl Db {
    pub fn new(url: &str, size: usize) -> Self {
        Self {
            inner: Arc::new(Inner {
                url: url.into(),
                idle: Mutex::new(Vec::new()),
                permits: Arc::new(Semaphore::new(size.max(1))),
            }),
        }
    }

    pub async fn get(&self) -> Result<Conn, tokio_postgres::Error> {
        let permit = self
            .inner
            .permits
            .clone()
            .acquire_owned()
            .await
            .expect("pool semaphore is never closed");
        loop {
            let c = self.inner.idle.lock().unwrap().pop();
            match c {
                Some(c) if c.is_closed() => continue,
                Some(c) => {
                    return Ok(Conn {
                        client: Some(c),
                        db: self.clone(),
                        _permit: permit,
                    })
                }
                None => break,
            }
        }
        let c = connect(&self.inner.url).await?;
        Ok(Conn {
            client: Some(c),
            db: self.clone(),
            _permit: permit,
        })
    }

    /// A connection outside the pool, for the sealer's advisory lock.
    pub async fn dedicated(&self) -> Result<Client, tokio_postgres::Error> {
        connect(&self.inner.url).await
    }

    /// Waits for the database, then applies migrations.
    pub async fn migrate(&self) -> Result<(), String> {
        let mut tries = 0;
        let mut c = loop {
            match self.get().await {
                Ok(c) => break c,
                Err(e) if tries < 30 => {
                    tries += 1;
                    tracing::info!("waiting for postgres: {e}");
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
                Err(e) => return Err(format!("connecting to postgres: {e}")),
            }
        };
        let tx = c.transaction().await.map_err(|e| describe(&e))?;
        // Serialize migrations across instances starting together.
        tx.execute("SELECT pg_advisory_xact_lock(7428590133)", &[])
            .await
            .map_err(|e| describe(&e))?;
        tx.batch_execute("CREATE TABLE IF NOT EXISTS schema_version (version int PRIMARY KEY)")
            .await
            .map_err(|e| describe(&e))?;
        let current: i32 = tx
            .query_one("SELECT coalesce(max(version), 0) FROM schema_version", &[])
            .await
            .map_err(|e| describe(&e))?
            .get(0);
        for (i, sql) in MIGRATIONS.iter().enumerate() {
            let v = i as i32 + 1;
            if v > current {
                tracing::info!("applying migration {v}");
                tx.batch_execute(sql)
                    .await
                    .map_err(|e| format!("migration {v}: {}", describe(&e)))?;
                tx.execute("INSERT INTO schema_version (version) VALUES ($1)", &[&v])
                    .await
                    .map_err(|e| describe(&e))?;
            }
        }
        tx.commit().await.map_err(|e| describe(&e))
    }
}

/// Append-only: never edit an applied migration, add a new one.
///
/// u32 and u64 protocol values are stored as bigint; u64 values above
/// i64::MAX never occur here (seqs, ms timestamps, quilt seqs).
const MIGRATIONS: &[&str] = &[
    r#"
-- One row per accepted message. msg_id is unique per gateway (spec 5.1),
-- and rows stay at least 7 days after sealing so resends get `duplicate`.
CREATE TABLE messages (
    msg_id          bytea PRIMARY KEY,
    sender          bytea NOT NULL,
    -- blake2b of the envelope bytes, to tell an exact resend apart
    envelope_digest bytea NOT NULL,
    thread_id       bytea NOT NULL,
    term            bigint NOT NULL,
    seq             bigint NOT NULL,
    reply_to        bytea,
    received_at_ms  bigint NOT NULL,
    -- the message Record, as it goes in the quilt
    record          bytea NOT NULL,
    -- 4-byte little-endian sizes of each chunk Record, in order
    chunk_sizes     bytea NOT NULL,
    -- 32-byte filter tags, concatenated (spec 5.7)
    tags            bytea NOT NULL,
    -- feed item that announced it; also the sealing queue order
    feed_id         bigint NOT NULL,
    quilt_seq       bigint,
    quilt_patch_id  text,
    UNIQUE (thread_id, term, seq)
);
CREATE INDEX messages_queue ON messages (feed_id) WHERE quilt_seq IS NULL;
CREATE INDEX messages_quilt ON messages (quilt_seq);
CREATE INDEX messages_reply ON messages (thread_id, reply_to) WHERE reply_to IS NOT NULL;
CREATE INDEX messages_received ON messages (received_at_ms);

CREATE TABLE chunks (
    msg_id          bytea NOT NULL,
    idx             int NOT NULL,
    record          bytea NOT NULL,
    quilt_patch_id  text,
    PRIMARY KEY (msg_id, idx)
);

-- seq counters, one per thread and term. The row lock serializes seq
-- assignment per thread across ingest instances (spec 7.8).
CREATE TABLE thread_terms (
    thread_id   bytea NOT NULL,
    term        bigint NOT NULL,
    last_seq    bigint NOT NULL,
    PRIMARY KEY (thread_id, term)
);

-- The public feed (spec 7.2). ids come from feed_counter, which every
-- writer updates last in its transaction: commits then happen in id order
-- and a rolled-back writer gives its id back, so readers polling id > n
-- never skip an item.
CREATE TABLE feed (
    id              bigint PRIMARY KEY,
    subject         text NOT NULL,
    thread_id       bytea,
    data            text NOT NULL,
    created_at_ms   bigint NOT NULL
);
CREATE TABLE feed_counter (
    one     bool PRIMARY KEY DEFAULT true CHECK (one),
    last_id bigint NOT NULL
);
INSERT INTO feed_counter VALUES (true, 0);

-- The sealing state machine (spec 7.3): frozen, stored, announced, done.
CREATE TABLE quilts (
    quilt_seq           bigint PRIMARY KEY,
    state               text NOT NULL,
    salt                bytea NOT NULL,
    frozen_at_ms        bigint NOT NULL,
    -- directory buckets in this quilt, 0 if none
    dir_buckets         int NOT NULL,
    prev_blob_id        bytea,
    first_received_ms   bigint,
    last_received_ms    bigint,
    message_count       int,
    filter              bytea,
    blob_id             bytea,
    blob_id_text        text,
    blob_object_id      bytea,
    end_epoch           bigint,
    announce_digest     text,
    tx_digest           text,
    -- from the QuiltSealed event
    package_version     bigint,
    announced_at_ms     bigint,
    done_at_ms          bigint
);

-- Where each thread last appeared, for ThreadEntry.prev_blob_id and the
-- directory (spec 5.11). Updated when a quilt is done.
CREATE TABLE directory (
    thread_id       bytea PRIMARY KEY,
    term            bigint NOT NULL,
    last_seq        bigint NOT NULL,
    last_blob_id    bytea NOT NULL,
    last_quilt_seq  bigint NOT NULL
);
"#,
    r#"
-- Expired Blob objects are burned for their storage rebate (spec 7.3).
ALTER TABLE quilts ADD COLUMN blob_burned_at_ms bigint, ADD COLUMN burn_digest text;
CREATE INDEX quilts_burnable ON quilts (end_epoch) WHERE state = 'done' AND blob_object_id IS NOT NULL AND blob_burned_at_ms IS NULL;
"#,
    r#"
-- The chain, gateway and package this database's data belongs to, so a
-- database isn't reused against a regenerated chain or another cap.
CREATE TABLE gateway_identity (
    one         bool PRIMARY KEY DEFAULT true CHECK (one),
    chain_id    text NOT NULL,
    gateway_id  bytea NOT NULL,
    package_id  bytea NOT NULL
);
"#,
    r#"
-- Messages are packed (spec 5.6): quilt_patch_id is now the pack's patch,
-- and the slot is where in the pack.
ALTER TABLE messages ADD COLUMN slot_pack int, ADD COLUMN slot_index int;
"#,
];

/// Tables holding a gateway's data, emptied by `reset_data`.
const DATA_TABLES: &str =
    "messages, chunks, thread_terms, feed, quilts, directory, gateway_identity";

impl Db {
    /// Checks that this database belongs to `chain_id`, `gateway` and the
    /// package `package`, and records them on first use. With `reset`, data
    /// from another chain or gateway is deleted instead of refused.
    pub async fn check_identity(
        &self,
        chain_id: &str,
        gateway: &Address,
        package: &Address,
        reset: bool,
    ) -> Result<(), String> {
        let mut c = self.get().await.map_err(|e| describe(&e))?;
        let tx = c.transaction().await.map_err(|e| describe(&e))?;
        let row = tx
            .query_opt(
                "SELECT chain_id, gateway_id, package_id FROM gateway_identity FOR UPDATE",
                &[],
            )
            .await
            .map_err(|e| describe(&e))?;
        if let Some(r) = row {
            let (have_chain, have_gw, have_pkg): (String, Vec<u8>, Vec<u8>) =
                (r.get(0), r.get(1), r.get(2));
            if have_chain == chain_id && have_gw == gateway[..] && have_pkg == package[..] {
                return Ok(());
            }
            let what = format!(
                "this database holds data for gateway {} (package {}) on chain {have_chain}, not gateway {} (package {}) on chain {chain_id}",
                hex0x(&have_gw),
                hex0x(&have_pkg),
                hex0x(gateway),
                hex0x(package)
            );
            if !reset {
                return Err(format!("{what}. Use a fresh database, or set [dev] reset_on_new_chain on a throwaway chain"));
            }
            tracing::warn!("{what}: deleting it ([dev] reset_on_new_chain)");
            tx.batch_execute(&format!(
                "TRUNCATE {DATA_TABLES}; UPDATE feed_counter SET last_id = 0;"
            ))
            .await
            .map_err(|e| describe(&e))?;
        }
        tx.execute(
            "INSERT INTO gateway_identity (chain_id, gateway_id, package_id) VALUES ($1, $2, $3)",
            &[&chain_id, &&gateway[..], &&package[..]],
        )
        .await
        .map_err(|e| describe(&e))?;
        tx.commit().await.map_err(|e| describe(&e))
    }
}

/// A Postgres error with the server's message, which Display leaves out.
pub fn describe(e: &tokio_postgres::Error) -> String {
    match e.as_db_error() {
        Some(d) => format!("{}: {}", d.code().code(), d.message()),
        None => e.to_string(),
    }
}

pub fn addr_of(b: &[u8]) -> voidwire_msg_protocol::Address {
    b.try_into().unwrap_or([0; 32])
}
