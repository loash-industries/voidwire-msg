//! Read endpoints, `/v1/info`, health, metrics, CORS, and the router with
//! the template-rust-stack-api middleware: request IDs, tracing, timeouts and
//! compression.

use crate::app::{now_ms, AppState};
use crate::error::{ApiError, ApiResult};
use crate::threads::Scope;
use crate::{feed, ingest, observability, stream};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, OriginalUri, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tower_http::compression::predicate::{DefaultPredicate, NotForContentType, Predicate};
use tower_http::compression::CompressionLayer;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;
use voidwire_msg_protocol::bloom;
use voidwire_msg_protocol::encoding::{b64url, from_b64url, hex0x, parse_address};
use voidwire_msg_protocol::names::{known, parse_msg_id};
use voidwire_msg_protocol::{Address, Bcs, BloomFilter, Position};

/// Requests that take longer than this get a 408. Websocket upgrades answer
/// at once and are not cut off; the longest ordinary request is a bundle
/// upload of up to `limits.max_bundle_bytes`.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

pub fn router(app: AppState) -> Router {
    let body_limit = app.cfg.raw.limits.max_bundle_bytes as usize + (1 << 20);
    // Message and chunk bodies are already compressed or encrypted: gzip them
    // and the CPU is wasted.
    let compress =
        DefaultPredicate::new().and(NotForContentType::const_new("application/octet-stream"));
    Router::new()
        .route("/v1/messages", post(ingest::post_message))
        .route("/v1/messages/{msg_id}", get(get_message))
        .route("/v1/messages/{msg_id}/chunks/{index}", get(get_chunk))
        .route("/v1/threads/{thread_id}/messages", get(thread_messages))
        .route("/v1/stream", get(stream::stream_ws))
        .route("/v1/feed", get(feed::feed_ws))
        .route("/v1/quilts", get(quilts))
        .route("/v1/search", post(search))
        .route("/v1/info", get(info))
        // Liveness and readiness, as in template-rust-stack-api; /healthz and
        // /readyz are the older names, kept for existing probes.
        .route("/health", get(health))
        .route("/readiness", get(ready))
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(ready))
        .route("/metrics", get(metrics))
        .fallback(|| async { ApiError::not_found("no such endpoint") })
        .layer(DefaultBodyLimit::max(body_limit))
        .layer(CompressionLayer::new().compress_when(compress))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            REQUEST_TIMEOUT,
        ))
        .layer(middleware::from_fn_with_state(app.clone(), cors))
        .layer(TraceLayer::new_for_http().make_span_with(observability::http_span))
        .layer(middleware::from_fn(observability::request_id))
        .with_state(app)
}

/// CORS for the configured origins, and `Quilt-Units: 0` on every
/// response: the public gateway is free (spec 7.7).
async fn cors(State(app): State<AppState>, req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|o| o.to_str().ok())
        .map(String::from);
    let allowed = origin
        .as_deref()
        .filter(|o| {
            app.cfg
                .raw
                .http
                .cors_origins
                .iter()
                .any(|a| a == "*" || a == o)
        })
        .map(String::from);
    let preflight = req.method() == Method::OPTIONS
        && req
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let mut r = if preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = r.headers_mut();
    h.insert("quilt-units", HeaderValue::from_static("0"));
    if let Some(o) = allowed.and_then(|o| HeaderValue::from_str(&o).ok()) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, o);
        h.append(header::VARY, HeaderValue::from_static("Origin"));
        h.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("Quilt-Units, RateLimit, RateLimit-Policy, Retry-After"),
        );
        if preflight {
            h.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, OPTIONS"),
            );
            h.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Quilt-Auth, Content-Type, Authorization"),
            );
            h.insert(
                header::ACCESS_CONTROL_MAX_AGE,
                HeaderValue::from_static("600"),
            );
        }
    }
    r
}

async fn health() -> Json<Value> {
    Json(json!({ "status": "OK" }))
}

/// Ready when the database answers.
async fn ready(State(app): State<AppState>) -> Response {
    match app.db.get().await {
        Ok(c) if c.query_one("SELECT 1", &[]).await.is_ok() => {
            Json(json!({ "status": "ready" })).into_response()
        }
        _ => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "unavailable", "reason": "database" })),
        )
            .into_response(),
    }
}

async fn metrics(State(app): State<AppState>) -> ApiResult<Response> {
    let c = app.db.get().await?;
    let r = c
        .query_one(
            "SELECT count(*), min(received_at_ms) FROM messages WHERE quilt_seq IS NULL",
            &[],
        )
        .await?;
    let depth: i64 = r.get(0);
    let oldest: Option<i64> = r.get(1);
    let age = oldest.map(|o| now_ms() as i64 - o).unwrap_or(0);
    let body = app.metrics.render(depth, age, app.hub.last());
    Ok((
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        body,
    )
        .into_response())
}

async fn info(State(app): State<AppState>) -> Json<Value> {
    let c = &app.cfg;
    let g = &c.raw.gateway;
    let l = &c.raw.limits;
    let ws = c.raw.http.public_url.replacen("http", "ws", 1);
    // OU scopes need Armature's package to check boards, and `ou-stake`
    // its staking packages too.
    let mut scopes = vec![known::SCOPE_MEMBERS];
    if app.threads.ous.enabled() {
        scopes.extend([known::SCOPE_OU, known::SCOPE_MEMBERS_OU]);
    }
    if app.threads.stake_enabled() {
        scopes.push(known::SCOPE_OU_STAKE);
    }
    let mut v = json!({
        "protocol": voidwire_msg_protocol::PROTOCOL_NAME,
        "api_versions": [1],
        "gateway": app.gateway_hex,
        "network": g.network,
        "package": { "original_id": hex0x(&c.original_package_id), "current_id": hex0x(&c.package_id), "version": "1" },
        "roles": g.roles,
        "accepts": {
            "envelope_versions": [voidwire_msg_protocol::ENVELOPE_VERSION],
            "auth": [known::AUTH_SEAL_SESSION, known::AUTH_SESSION, known::AUTH_WALLET],
            "wallet_schemes": voidwire_msg_chain::verify::WALLET_SCHEMES.iter()
                .filter(|(f, _)| g.accept_zklogin || *f != voidwire_msg_chain::verify::ZKLOGIN)
                .map(|(_, n)| *n).collect::<Vec<_>>(),
            "scopes": scopes,
            "ciphers": [known::CIPHER_AES_256_GCM],
            "compression": [known::COMPRESSION_NONE, known::COMPRESSION_ZSTD],
            "request_auth_versions": [voidwire_msg_protocol::REQUEST_AUTH_VERSION],
        },
        "writes": {
            "record_types": { "pack": [1], "message": [1], "chunk": [1], "meta": [1], "dir": [1] },
            "filter_types": [known::FILTER_BLOOM],
        },
        "feed": { "ws": format!("{ws}/v1/feed"), "retention_ms": c.feed_retention.as_millis().to_string(), "relays": [] },
        "ou_refresh_ms": c.ou_refresh.as_millis().to_string(),
        "sealing": {
            "max_wait_ms": c.max_wait.as_millis().to_string(),
            "max_quilt_bytes": g.max_quilt_bytes.to_string(),
            "directory_interval_ms": c.directory_interval.as_millis().to_string(),
            "dir_buckets": g.dir_buckets,
            "retention_epochs": g.retention_epochs,
            "renewal": g.renewal,
        },
        "limits": {
            "max_envelope_bytes": l.max_envelope_bytes,
            "max_bundle_bytes": l.max_bundle_bytes.to_string(),
            "chunk_bytes": l.chunk_bytes,
            "clock_skew_ms": c.clock_skew.as_millis().to_string(),
        },
        "pricing": { "model": "free", "unit": "cu" },
        "rate_limits": {
            "messages_per_minute_per_address": l.messages_per_minute_per_address,
            "messages_per_day_per_address": l.messages_per_day_per_address,
            "bytes_per_day_per_address": l.bytes_per_day_per_address.to_string(),
            "messages_per_minute_per_thread": l.messages_per_minute_per_thread,
        },
        "unanchored": c.unanchored(),
    });
    // Unanchored gateways have no cap to sign with; SDKs in dev skip the check.
    if let Some(p) = app.url_proof.get() {
        v["proof"] = p;
    }
    Json(v)
}

fn msg_id_param(s: &str) -> ApiResult<[u8; 16]> {
    parse_msg_id(s).ok_or_else(|| ApiError::malformed("msg_id is 22 characters of base64url"))
}

async fn get_message(
    State(app): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let msg_id = msg_id_param(&id)?;
    let c = app.db.get().await?;
    let Some(r) = c
        .query_opt(
            "SELECT m.term, m.seq, m.record, m.quilt_patch_id, q.state, q.blob_id_text, q.tx_digest, q.end_epoch, \
             (SELECT array_agg(quilt_patch_id ORDER BY idx) FROM chunks WHERE msg_id = m.msg_id), m.slot_pack, m.slot_index \
             FROM messages m LEFT JOIN quilts q ON q.quilt_seq = m.quilt_seq WHERE m.msg_id = $1",
            &[&&msg_id[..]],
        )
        .await?
    else {
        return Err(ApiError::not_found("no message with that msg_id here"));
    };
    let position = Position {
        term: r.get::<_, i64>(0) as u32,
        seq: r.get::<_, i64>(1) as u64,
    };
    let mut out = json!({
        "msg_id": id,
        "status": "accepted",
        "position": position.to_string(),
        "record": b64url(r.get::<_, &[u8]>(2)),
    });
    if r.get::<_, Option<&str>>(4) == Some("done") {
        out["status"] = "sealed".into();
        let mut sealed = json!({
            "blob_id": r.get::<_, Option<&str>>(5),
            "quilt_patch_id": r.get::<_, Option<&str>>(3),
            "slot": slot_json(r.get(9), r.get(10)),
            "end_epoch": r.get::<_, Option<i64>>(7).map(|e| e.to_string()),
        });
        if let Some(d) = r.get::<_, Option<&str>>(6) {
            sealed["tx_digest"] = d.into();
        }
        if let Some(ids) = r.get::<_, Option<Vec<Option<String>>>>(8) {
            sealed["chunk_patch_ids"] = ids.into();
        }
        out["sealed"] = sealed;
    }
    Ok(Json(out))
}

async fn get_chunk(
    State(app): State<AppState>,
    Path((id, index)): Path<(String, u16)>,
) -> ApiResult<Response> {
    let msg_id = msg_id_param(&id)?;
    let c = app.db.get().await?;
    let row = c
        .query_opt(
            "SELECT record FROM chunks WHERE msg_id = $1 AND idx = $2",
            &[&&msg_id[..], &(index as i32)],
        )
        .await?;
    let Some(row) = row else {
        return Err(ApiError::not_found(
            "no such chunk here; sealed chunks are read from Walrus",
        ));
    };
    let bytes: Vec<u8> = row.get(0);
    Ok(([(header::CONTENT_TYPE, "application/octet-stream")], bytes).into_response())
}

/// Checks a reader's access to a thread for the live stream: membership,
/// under the thread's scope. Reads are never refused for living on another
/// gateway. History doesn't use it (`thread_messages`). A subscription names
/// no route, so on an `ou-stake` thread a reader is checked through their
/// own account delegate.
pub async fn check_reader(app: &AppState, thread_id: &Address, who: &Address) -> ApiResult<()> {
    if app.cfg.unanchored() {
        return Ok(());
    }
    for fresh in [false, true] {
        let view = if fresh {
            app.threads.refresh_or_wait(thread_id).await
        } else {
            app.threads.get(thread_id).await
        }
        .map_err(ApiError::upstream)?;
        let Some(t) = view else {
            if fresh {
                return Err(ApiError::not_member(format!(
                    "no Thread object {}",
                    hex0x(thread_id)
                )));
            }
            continue;
        };
        if let Scope::Unsupported(s) = &t.scope {
            return Err(ApiError::unsupported(format!("thread scope {s:?}")));
        }
        if app
            .threads
            .not_member(&t, who, None, fresh)
            .await
            .map_err(ApiError::upstream)?
            .is_none()
        {
            return Ok(());
        }
    }
    Err(ApiError::not_member("not a member of this thread"))
}

/// One stored message for a reader.
pub struct Row {
    pub position: Position,
    pub record: Vec<u8>,
    pub sealed: bool,
    pub quilt_patch_id: Option<String>,
    pub blob_id: Option<String>,
    pub tx_digest: Option<String>,
    pub slot: Value,
}

/// `{ "pack", "index" }`: where a sealed message is in its pack (5.6).
pub fn slot_json(pack: Option<i32>, index: Option<i32>) -> Value {
    match (pack, index) {
        (Some(p), Some(i)) => json!({ "pack": p, "index": i }),
        _ => Value::Null,
    }
}

const ROW_SQL: &str = "SELECT m.term, m.seq, m.record, q.state = 'done', m.quilt_patch_id, q.blob_id_text, q.tx_digest, m.slot_pack, m.slot_index \
                       FROM messages m LEFT JOIN quilts q ON q.quilt_seq = m.quilt_seq";

fn rows(rs: Vec<tokio_postgres::Row>) -> Vec<Row> {
    rs.iter()
        .map(|r| Row {
            position: Position {
                term: r.get::<_, i64>(0) as u32,
                seq: r.get::<_, i64>(1) as u64,
            },
            record: r.get(2),
            sealed: r.get::<_, Option<bool>>(3).unwrap_or(false),
            quilt_patch_id: r.get(4),
            blob_id: r.get(5),
            tx_digest: r.get(6),
            slot: slot_json(r.get(7), r.get(8)),
        })
        .collect()
}

/// Messages after a position, oldest first.
pub async fn page_after(
    app: &AppState,
    thread: &Address,
    after: Position,
    limit: i64,
) -> ApiResult<Vec<Row>> {
    let c = app.db.get().await?;
    let rs = c
        .query(
            &format!("{ROW_SQL} WHERE m.thread_id = $1 AND (m.term, m.seq) > ($2, $3) ORDER BY m.term, m.seq LIMIT $4"),
            &[&&thread[..], &(after.term as i64), &(after.seq as i64), &limit],
        )
        .await?;
    Ok(rows(rs))
}

pub fn message_json(r: &Row) -> Value {
    let mut v = json!({ "record": b64url(&r.record), "status": if r.sealed { "sealed" } else { "accepted" }, "position": r.position.to_string() });
    // A sealed item names its quilt and announcement, so the reader can
    // read announced_at_ms from Sui (spec 7.2). Unanchored: no tx_digest.
    if r.sealed {
        v["blob_id"] = r.blob_id.clone().into();
        v["quilt_patch_id"] = r.quilt_patch_id.clone().into();
        v["slot"] = r.slot.clone();
        if let Some(d) = &r.tx_digest {
            v["tx_digest"] = d.clone().into();
        }
    }
    v
}

#[derive(Deserialize)]
struct ThreadQuery {
    before: Option<String>,
    after: Option<String>,
    limit: Option<i64>,
    reply_to: Option<String>,
}

fn position_param(s: &str) -> ApiResult<Position> {
    s.parse().map_err(|e: &str| ApiError::malformed(e))
}

async fn thread_messages(
    State(app): State<AppState>,
    Path(thread): Path<String>,
    Query(q): Query<ThreadQuery>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let thread = parse_address(&thread).map_err(|_| ApiError::malformed("thread_id is 0x hex"))?;
    let auth = headers
        .get("quilt-auth")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| ApiError::bad_signature("Quilt-Auth header required"))?;
    let path = uri
        .path_and_query()
        .map(|p| p.as_str())
        .unwrap_or(uri.path());
    // A signed request, so reads can be attributed and limited, but no
    // membership check (spec 7.2): records are encrypted and signed, and what
    // they show in the clear (sender, reply_to, sizes, position) the public
    // feed and sealed quilts already make public. Readers who aren't members
    // get the thread's shape and nothing they can decrypt. The live stream
    // stays members-only.
    app.verifier
        .request(auth, &app.cfg.gateway_id, "GET", path, b"", now_ms())
        .await?;

    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let c = app.db.get().await?;
    let mut list = if let Some(r) = &q.reply_to {
        let target = msg_id_param(r)?;
        let after = q
            .after
            .as_deref()
            .map(position_param)
            .transpose()?
            .unwrap_or(Position { term: 0, seq: 0 });
        let rs = c
            .query(
                &format!("{ROW_SQL} WHERE m.thread_id = $1 AND m.reply_to = $2 AND (m.term, m.seq) > ($3, $4) ORDER BY m.term, m.seq LIMIT $5"),
                &[&&thread[..], &&target[..], &(after.term as i64), &(after.seq as i64), &(limit + 1)],
            )
            .await?;
        rows(rs)
    } else if let Some(a) = &q.after {
        page_after(&app, &thread, position_param(a)?, limit + 1).await?
    } else {
        let b = q
            .before
            .as_deref()
            .map(position_param)
            .transpose()?
            .unwrap_or(Position {
                term: u32::MAX,
                seq: i64::MAX as u64,
            });
        let rs = c
            .query(
                &format!("{ROW_SQL} WHERE m.thread_id = $1 AND (m.term, m.seq) < ($2, $3) ORDER BY m.term DESC, m.seq DESC LIMIT $4"),
                &[&&thread[..], &(b.term as i64), &(b.seq.min(i64::MAX as u64) as i64), &(limit + 1)],
            )
            .await?;
        rows(rs)
    };
    let more = list.len() as i64 > limit;
    list.truncate(limit as usize);
    let mut out = json!({
        "messages": list.iter().map(message_json).collect::<Vec<_>>(),
        "includes_unsealed": includes_unsealed(&app, &thread).await,
    });
    if more {
        if let Some(last) = list.last() {
            out["next"] = last.position.to_string().into();
        }
    }
    Ok(Json(out))
}

/// True when this gateway is the thread's home, so it holds every
/// unsealed message. It follows no other feeds yet.
async fn includes_unsealed(app: &AppState, thread: &Address) -> bool {
    if app.cfg.unanchored() {
        return true;
    }
    matches!(app.threads.get(thread).await, Ok(Some(t)) if t.home == app.cfg.gateway_id)
}

pub fn quilt_summary(app: &AppState, r: &tokio_postgres::Row) -> Value {
    let prev: Option<Vec<u8>> = r.get("prev_blob_id");
    let s = |k: &str| r.get::<_, Option<i64>>(k).map(|e| e.to_string());
    let mut v = json!({
        "gateway": app.gateway_hex,
        "package_version": s("package_version"),
        "blob_id": r.get::<_, Option<&str>>("blob_id_text"),
        "quilt_seq": r.get::<_, i64>("quilt_seq").to_string(),
        "prev_blob_id": prev.map(|p| b64url(&p)),
        "end_epoch": s("end_epoch"),
        "announced_at_ms": s("announced_at_ms"),
        "dir_buckets": r.get::<_, i32>("dir_buckets"),
        "meta_version": 1,
        "first_received_ms": s("first_received_ms"),
        "last_received_ms": s("last_received_ms"),
        "message_count": r.get::<_, Option<i32>>("message_count"),
        "filter": { "type": known::FILTER_BLOOM, "data": r.get::<_, Option<Vec<u8>>>("filter").map(|f| b64url(&f)) },
    });
    if let Some(d) = r.get::<_, Option<&str>>("tx_digest") {
        v["tx_digest"] = d.into();
    }
    v
}

pub const QUILT_COLS: &str = "quilt_seq, blob_id_text, prev_blob_id, end_epoch, dir_buckets, first_received_ms, last_received_ms, \
                              message_count, filter, tx_digest, package_version, announced_at_ms";

#[derive(Deserialize)]
struct QuiltsQuery {
    gateway: Option<String>,
    after_seq: Option<u64>,
    limit: Option<i64>,
}

async fn quilts(
    State(app): State<AppState>,
    Query(q): Query<QuiltsQuery>,
) -> ApiResult<Json<Value>> {
    if let Some(g) = &q.gateway {
        let g = parse_address(g).map_err(|_| ApiError::malformed("gateway is 0x hex"))?;
        if g != app.cfg.gateway_id {
            return Ok(Json(json!({ "quilts": [] })));
        }
    }
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let c = app.db.get().await?;
    let rs = c
        .query(
            &format!("SELECT {QUILT_COLS} FROM quilts WHERE state = 'done' AND quilt_seq > $1 ORDER BY quilt_seq LIMIT $2"),
            &[&(q.after_seq.unwrap_or(0) as i64), &(limit + 1)],
        )
        .await?;
    let more = rs.len() as i64 > limit;
    let list: Vec<Value> = rs
        .iter()
        .take(limit as usize)
        .map(|r| quilt_summary(&app, r))
        .collect();
    let mut out = json!({ "quilts": list });
    if more {
        out["next"] = rs[limit as usize - 1]
            .get::<_, i64>("quilt_seq")
            .to_string()
            .into();
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
struct SearchBody {
    tags: Vec<String>,
    from_ms: Option<String>,
    to_ms: Option<String>,
    cursor: Option<String>,
}

/// Quilts whose filter may hold any of the tags (spec 7.2).
async fn search(State(app): State<AppState>, body: Bytes) -> ApiResult<Json<Value>> {
    let b: SearchBody =
        serde_json::from_slice(&body).map_err(|e| ApiError::malformed(format!("search: {e}")))?;
    if b.tags.is_empty() || b.tags.len() > 64 {
        return Err(ApiError::malformed("search takes 1 to 64 tags"));
    }
    let tags: Vec<[u8; 32]> = b
        .tags
        .iter()
        .map(|t| from_b64url(t).ok().and_then(|v| v.try_into().ok()))
        .collect::<Option<_>>()
        .ok_or_else(|| ApiError::malformed("tags are 32 bytes of base64url"))?;
    let num = |s: &Option<String>, d: i64| {
        s.as_deref()
            .map(|v| {
                v.parse::<i64>()
                    .map_err(|_| ApiError::malformed("bad number"))
            })
            .transpose()
            .map(|v| v.unwrap_or(d))
    };
    let (from, to, cursor) = (
        num(&b.from_ms, 0)?,
        num(&b.to_ms, i64::MAX)?,
        num(&b.cursor, 0)?,
    );
    let c = app.db.get().await?;
    let rs = c
        .query(
            &format!(
                "SELECT {QUILT_COLS} FROM quilts WHERE state = 'done' AND quilt_seq > $1 \
                 AND last_received_ms >= $2 AND first_received_ms <= $3 ORDER BY quilt_seq LIMIT 2000"
            ),
            &[&cursor, &from, &to],
        )
        .await?;
    let mut found = Vec::new();
    let mut last_seen = None;
    for r in &rs {
        last_seen = Some(r.get::<_, i64>("quilt_seq"));
        let hit = match r
            .get::<_, Option<Vec<u8>>>("filter")
            .and_then(|f| BloomFilter::from_bcs(&f).ok())
        {
            Some(f) => tags.iter().any(|t| bloom::contains(&f, t)),
            None => true,
        };
        if hit {
            found.push(quilt_summary(&app, r));
            if found.len() == 100 {
                break;
            }
        }
    }
    let mut out = json!({ "quilts": found });
    if found.len() == 100 || rs.len() == 2000 {
        if let Some(s) = last_seen {
            out["next"] = s.to_string().into();
        }
    }
    Ok(Json(out))
}
