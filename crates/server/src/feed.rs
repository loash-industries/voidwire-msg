//! The public feed (spec 7.2): items stored in Postgres with gap-free ids,
//! a pump that loads new items and broadcasts them in id order, and the
//! `/v1/feed` WebSocket.
//!
//! Each connection tracks `processed`, the newest id it has handled from
//! the broadcast. A replay for a new subscription covers (after,
//! processed]; anything newer comes through the broadcast, in order, so
//! nothing is skipped or sent twice.

use crate::app::{now_ms, AppState};
use crate::db::{addr_of, Db};
use crate::error::ws_error;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Notify};
use tokio_postgres::Transaction;
use voidwire_msg_protocol::subjects::matches;
use voidwire_msg_protocol::{Address, WS_SUBPROTOCOL};

#[derive(Debug)]
pub struct FeedItem {
    pub id: u64,
    pub subject: String,
    pub thread_id: Option<Address>,
    pub data: Value,
}

pub struct NewItem {
    pub subject: String,
    pub thread_id: Option<Address>,
    pub data: Value,
}

pub struct Hub {
    tx: broadcast::Sender<Arc<FeedItem>>,
    last: AtomicU64,
    /// Nudges the pump after a local commit.
    pub wake: Notify,
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

impl Hub {
    pub fn new() -> Self {
        Self {
            tx: broadcast::channel(8192).0,
            last: AtomicU64::new(0),
            wake: Notify::new(),
        }
    }
    /// A receiver, and the id of the newest item sent before it subscribed.
    pub fn subscribe(&self) -> (broadcast::Receiver<Arc<FeedItem>>, u64) {
        let rx = self.tx.subscribe();
        (rx, self.last.load(Ordering::SeqCst))
    }
    pub fn last(&self) -> u64 {
        self.last.load(Ordering::SeqCst)
    }
}

/// Appends items to the feed and returns the first one's id. Call it last
/// in the transaction: the counter row lock is held until commit.
pub async fn append(
    tx: &Transaction<'_>,
    items: &[NewItem],
    now: u64,
) -> Result<u64, tokio_postgres::Error> {
    if items.is_empty() {
        return Ok(0);
    }
    let n = items.len() as i64;
    let last: i64 = tx
        .query_one(
            "UPDATE feed_counter SET last_id = last_id + $1 RETURNING last_id",
            &[&n],
        )
        .await?
        .get(0);
    let first = last - n + 1;
    let ids: Vec<i64> = (first..=last).collect();
    let subjects: Vec<&str> = items.iter().map(|i| i.subject.as_str()).collect();
    let threads: Vec<Option<&[u8]>> = items
        .iter()
        .map(|i| i.thread_id.as_ref().map(|t| &t[..]))
        .collect();
    let data: Vec<String> = items.iter().map(|i| i.data.to_string()).collect();
    tx.execute(
        "INSERT INTO feed (id, subject, thread_id, data, created_at_ms) \
         SELECT id, subject, thread_id, data, $5 FROM unnest($1::bigint[], $2::text[], $3::bytea[], $4::text[]) AS t(id, subject, thread_id, data)",
        &[&ids, &subjects, &threads, &data, &(now as i64)],
    )
    .await?;
    Ok(first as u64)
}

/// Items after `after`, oldest first.
pub async fn load(
    db: &Db,
    after: u64,
    upto: u64,
    limit: i64,
) -> Result<Vec<FeedItem>, tokio_postgres::Error> {
    let c = db.get().await?;
    let rows = c
        .query(
            "SELECT id, subject, thread_id, data FROM feed WHERE id > $1 AND id <= $2 ORDER BY id LIMIT $3",
            &[&(after as i64), &(upto as i64), &limit],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| FeedItem {
            id: r.get::<_, i64>(0) as u64,
            subject: r.get(1),
            thread_id: r.get::<_, Option<Vec<u8>>>(2).map(|b| addr_of(&b)),
            data: serde_json::from_str(r.get::<_, &str>(3)).unwrap_or(Value::Null),
        })
        .collect())
}

/// Loads committed items in id order and broadcasts them.
pub async fn pump(app: AppState) {
    let mut last = loop {
        match app.db.get().await {
            Ok(c) => match c.query_one("SELECT last_id FROM feed_counter", &[]).await {
                Ok(r) => break r.get::<_, i64>(0) as u64,
                Err(e) => tracing::warn!("feed pump: {}", crate::db::describe(&e)),
            },
            Err(e) => tracing::warn!("feed pump: {}", crate::db::describe(&e)),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    };
    app.hub.last.store(last, Ordering::SeqCst);
    let mut full = false;
    loop {
        if !full {
            tokio::select! {
                _ = app.hub.wake.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(250)) => {}
            }
        }
        match load(&app.db, last, i64::MAX as u64, 1000).await {
            Ok(items) => {
                full = items.len() == 1000;
                for it in items {
                    last = it.id;
                    app.hub.last.store(last, Ordering::SeqCst);
                    let _ = app.hub.tx.send(Arc::new(it));
                }
            }
            Err(e) => {
                tracing::warn!("feed pump: {}", crate::db::describe(&e));
                full = false;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

/// Deletes feed items older than the retention.
pub async fn prune(app: &AppState) -> Result<u64, tokio_postgres::Error> {
    let cutoff = now_ms().saturating_sub(app.cfg.feed_retention.as_millis() as u64) as i64;
    let c = app.db.get().await?;
    c.execute("DELETE FROM feed WHERE created_at_ms < $1", &[&cutoff])
        .await
}

pub fn item_frame(it: &FeedItem) -> String {
    json!({ "op": "item", "subject": it.subject, "cursor": it.id.to_string(), "data": it.data })
        .to_string()
}

pub async fn send_text(socket: &mut WebSocket, s: String) -> bool {
    socket.send(Message::Text(s.into())).await.is_ok()
}

pub struct Gauge<'a>(pub &'a AtomicU64);
impl<'a> Gauge<'a> {
    pub fn up(a: &'a AtomicU64) -> Self {
        a.fetch_add(1, Ordering::Relaxed);
        Self(a)
    }
}
impl Drop for Gauge<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub async fn feed_ws(State(app): State<AppState>, ws: WebSocketUpgrade) -> Response {
    ws.protocols([WS_SUBPROTOCOL])
        .max_message_size(64 * 1024)
        .on_upgrade(move |s| feed_conn(app, s))
}

const MAX_PATTERNS: usize = 64;

async fn feed_conn(app: AppState, mut socket: WebSocket) {
    let _g = Gauge::up(&app.metrics.feed_followers);
    let (mut rx, mut processed) = app.hub.subscribe();
    let mut patterns: Vec<String> = Vec::new();
    loop {
        tokio::select! {
            msg = socket.recv() => {
                let text = match msg {
                    Some(Ok(Message::Text(t))) => t,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => continue,
                };
                let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                    if !send_text(&mut socket, ws_error("malformed", "frames are JSON").to_string()).await { break }
                    continue;
                };
                match frame["op"].as_str() {
                    Some("subscribe") => {
                        let subs: Vec<String> = frame["subjects"].as_array().into_iter().flatten().filter_map(|s| s.as_str().map(String::from)).collect();
                        if subs.is_empty() || patterns.len() + subs.len() > MAX_PATTERNS || subs.iter().any(|s| s.is_empty() || s.len() > 512) {
                            if !send_text(&mut socket, ws_error("malformed", "subscribe needs 1 to 64 subjects").to_string()).await { break }
                            continue;
                        }
                        if let Some(after) = frame.get("after").filter(|v| !v.is_null()) {
                            let Some(after) = after.as_str().and_then(|s| s.parse::<u64>().ok()) else {
                                if !send_text(&mut socket, ws_error("malformed", "after is a cursor string").to_string()).await { break }
                                continue;
                            };
                            match replay(&app, &mut socket, &subs, after, processed).await {
                                Ok(true) => {}
                                Ok(false) => break,
                                Err(code) => {
                                    if !send_text(&mut socket, ws_error(code, "can't replay from that cursor; starting live").to_string()).await { break }
                                }
                            }
                        }
                        let ack = json!({ "op": "subscribed", "subjects": subs, "cursor": processed.to_string() }).to_string();
                        patterns.extend(subs);
                        if !send_text(&mut socket, ack).await { break }
                    }
                    Some("unsubscribe") => {
                        let subs: Vec<&str> = frame["subjects"].as_array().into_iter().flatten().filter_map(|s| s.as_str()).collect();
                        patterns.retain(|p| !subs.contains(&p.as_str()));
                    }
                    Some("ping") => {
                        if !send_text(&mut socket, json!({ "op": "pong", "id": frame["id"] }).to_string()).await { break }
                    }
                    _ => {}
                }
            }
            item = rx.recv() => {
                match item {
                    Ok(it) => {
                        if it.id <= processed { continue }
                        processed = it.id;
                        if patterns.iter().any(|p| matches(p, &it.subject)) && !send_text(&mut socket, item_frame(&it)).await { break }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let upto = app.hub.last();
                        match replay(&app, &mut socket, &patterns, processed, upto).await {
                            Ok(true) => processed = processed.max(upto),
                            _ => break,
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

/// Sends stored items in (after, upto] matching `subs`. `Ok(false)` means
/// the socket closed.
async fn replay(
    app: &AppState,
    socket: &mut WebSocket,
    subs: &[String],
    after: u64,
    upto: u64,
) -> Result<bool, &'static str> {
    if after >= upto {
        return Ok(true);
    }
    let oldest: Option<i64> = match app.db.get().await {
        Ok(c) => c
            .query_one("SELECT min(id) FROM feed", &[])
            .await
            .map_err(|_| "internal")?
            .get(0),
        Err(_) => return Err("internal"),
    };
    if let Some(oldest) = oldest {
        if after + 1 < oldest as u64 {
            return Err("cursor_expired");
        }
    }
    let mut cursor = after;
    loop {
        let items = load(&app.db, cursor, upto, 500)
            .await
            .map_err(|_| "internal")?;
        let Some(last) = items.last().map(|i| i.id) else {
            return Ok(true);
        };
        for it in &items {
            if subs.iter().any(|p| matches(p, &it.subject))
                && !send_text(socket, item_frame(it)).await
            {
                return Ok(false);
            }
        }
        cursor = last;
    }
}
