//! `POST /v1/messages` (spec 7.2): checks a bundle in the spec's order,
//! assigns its seq and commits it, then puts it on the feed.

use crate::app::{now_ms, AppState};
use crate::error::{ApiError, ApiResult};
use crate::feed::{self, NewItem};
use crate::multipart;
use crate::threads::{Scope, ThreadView};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use voidwire_msg_protocol::encoding::{b64url, from_b64url, hex0x};
use voidwire_msg_protocol::hash::{blake2b256, chunk_digest};
use voidwire_msg_protocol::names::{is_valid_name, known};
use voidwire_msg_protocol::ou_stake::{via_of, ViaError, EXT_VIA};
use voidwire_msg_protocol::record::{decode_record, message_record, Body};
use voidwire_msg_protocol::{
    subjects, Address, Digest, EnvelopeBytes, EnvelopeError, MsgId, Position, StoredMessage,
};

/// `ous` from v0.4 is gone (v0.5): unknown fields are ignored.
#[derive(Deserialize)]
struct Submit {
    envelope: String,
}

pub struct Accepted {
    msg_id: MsgId,
    position: Position,
    received_at_ms: u64,
    remaining: Option<crate::limits::Remaining>,
}

fn position_body(msg_id: &MsgId, p: Position, received_at_ms: u64) -> Value {
    json!({ "msg_id": b64url(msg_id), "position": p.to_string(), "received_at_ms": received_at_ms.to_string() })
}

pub async fn post_message(
    State(app): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    match ingest(&app, &headers, &body).await {
        Ok(a) => {
            app.metrics
                .accepted
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let mut r = (
                StatusCode::ACCEPTED,
                axum::Json(position_body(&a.msg_id, a.position, a.received_at_ms)),
            )
                .into_response();
            rate_headers(&app, &mut r, a.remaining);
            r
        }
        Err(e) => {
            if e.code == "duplicate" {
                app.metrics
                    .duplicates
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            } else {
                app.metrics.reject(e.code);
            }
            let mut r = e.into_response();
            rate_headers(&app, &mut r, None);
            r
        }
    }
}

fn rate_headers(app: &AppState, r: &mut Response, remaining: Option<crate::limits::Remaining>) {
    if let Ok(v) = HeaderValue::from_str(&app.limiter.policy_header()) {
        r.headers_mut().insert("ratelimit-policy", v);
    }
    if let Some(rem) = remaining {
        if let Ok(v) = HeaderValue::from_str(&format!(
            "\"messages\";r={};t={}",
            rem.messages, rem.reset_s
        )) {
            r.headers_mut().insert("ratelimit", v);
        }
    }
}

/// Splits a submission into its JSON and its chunk records.
fn split_body<'a>(headers: &HeaderMap, body: &'a [u8]) -> ApiResult<(&'a [u8], Vec<&'a [u8]>)> {
    let ct = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if let Some(b) = multipart::boundary(ct) {
        let mut parts = multipart::parse(body, &b)
            .map_err(ApiError::malformed)?
            .into_iter();
        let first = parts
            .next()
            .ok_or_else(|| ApiError::malformed("multipart body has no parts"))?;
        Ok((first, parts.collect()))
    } else if ct.is_empty()
        || ct
            .split(';')
            .next()
            .is_some_and(|m| m.trim().eq_ignore_ascii_case("application/json"))
    {
        Ok((body, Vec::new()))
    } else {
        Err(ApiError::malformed(format!(
            "content type {ct:?}: send application/json, or multipart/form-data with chunks"
        )))
    }
}

/// Step 1: what this gateway accepts (spec 5.2). `via_ok`: the critical
/// `via` extension is understood, because `ou-stake` threads are checked.
fn check_header(e: &voidwire_msg_protocol::Envelope, via_ok: bool) -> ApiResult<()> {
    let name = |what: &str, s: &str| -> ApiResult<()> {
        if is_valid_name(s) {
            Ok(())
        } else {
            Err(ApiError::malformed(format!(
                "{what} {s:?} isn't a valid name"
            )))
        }
    };
    name("cipher", &e.cipher)?;
    name("compression", &e.compression)?;
    name("auth type", &e.auth.kind)?;
    if e.cipher != known::CIPHER_AES_256_GCM {
        return Err(ApiError::unsupported(format!("cipher {:?}", e.cipher)));
    }
    if e.compression != known::COMPRESSION_NONE && e.compression != known::COMPRESSION_ZSTD {
        return Err(ApiError::unsupported(format!(
            "compression {:?}",
            e.compression
        )));
    }
    if ![
        known::AUTH_SEAL_SESSION,
        known::AUTH_SESSION,
        known::AUTH_WALLET,
    ]
    .contains(&e.auth.kind.as_str())
    {
        return Err(ApiError::unsupported(format!(
            "auth type {:?}",
            e.auth.kind
        )));
    }
    for x in &e.ext {
        name("extension", &x.name)?;
        if x.critical && !(via_ok && x.name == EXT_VIA) {
            return Err(ApiError::unsupported(format!(
                "critical extension {:?}",
                x.name
            )));
        }
    }
    if e.nonce.len() != 12 {
        return Err(ApiError::malformed("aes-256-gcm takes a 12-byte nonce"));
    }
    if e.ciphertext.len() < 16 {
        return Err(ApiError::malformed("ciphertext is shorter than its tag"));
    }
    if e.dict.is_some() && e.compression != known::COMPRESSION_ZSTD {
        return Err(ApiError::malformed("a dictionary needs zstd compression"));
    }
    if e.chunks.len() > u16::MAX as usize + 1 {
        return Err(ApiError::malformed("too many chunks"));
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct Existing {
    sender: Address,
    envelope_digest: Digest,
    position: Position,
    received_at_ms: u64,
}

async fn existing(app: &AppState, msg_id: &MsgId) -> ApiResult<Option<Existing>> {
    let c = app.db.get().await?;
    let row = c
        .query_opt("SELECT sender, envelope_digest, term, seq, received_at_ms FROM messages WHERE msg_id = $1", &[&&msg_id[..]])
        .await?;
    Ok(row.map(|r| Existing {
        sender: crate::db::addr_of(r.get::<_, &[u8]>(0)),
        envelope_digest: crate::db::addr_of(r.get::<_, &[u8]>(1)),
        position: Position {
            term: r.get::<_, i64>(2) as u32,
            seq: r.get::<_, i64>(3) as u64,
        },
        received_at_ms: r.get::<_, i64>(4) as u64,
    }))
}

/// A msg_id this gateway already accepted (spec 7.2 step 5): a resend from
/// the same sender gets its original position back, and the first envelope
/// is kept; another sender gets `msg_id_taken`.
fn duplicate(msg_id: &MsgId, sender: &Address, x: Existing) -> ApiError {
    if x.sender != *sender {
        return ApiError::new(
            StatusCode::CONFLICT,
            "msg_id_taken",
            "another sender has used this msg_id on this gateway; pick a new one",
        );
    }
    let body = position_body(msg_id, x.position, x.received_at_ms);
    let mut e = ApiError::new(StatusCode::CONFLICT, "duplicate", "already accepted");
    if let Value::Object(m) = body {
        e.extra = m.clone();
        e.top = m;
    }
    e
}

/// The thread checks' outcome: the term, the message's filter tags, and
/// whether the sender's per-minute limit was already taken (on an
/// `ou-stake` thread, before the membership read).
struct ThreadChecked {
    term: u32,
    tags: Vec<Digest>,
    burst_taken: bool,
}

/// Steps 6, 7 and 8 against the Thread object and its OUs. Returns the
/// term and the message's filter tags (spec 5.7). A negative answer is
/// re-read once from Sui, the thread and its OUs, so a member added or a
/// key rotated moments ago isn't refused. A message under the key version
/// after the newest one the gateway sees waits up to 3 seconds for GraphQL
/// to catch up, rather than sending its client to rotate again.
async fn check_thread(
    app: &AppState,
    env: &voidwire_msg_protocol::Envelope,
    via: Option<&Address>,
    now: u64,
) -> ApiResult<ThreadChecked> {
    if app.cfg.unanchored() {
        return Ok(ThreadChecked {
            term: 0,
            tags: vec![
                voidwire_msg_protocol::hash::thread_tag(&env.thread_id),
                voidwire_msg_protocol::hash::address_tag(&env.sender),
            ],
            burst_taken: false,
        });
    }
    let mut burst_taken = false;
    let mut fresh = false;
    let mut waits = [500, 1000, 1500].into_iter();
    loop {
        let view = if fresh {
            app.threads.refresh_or_wait(&env.thread_id).await
        } else {
            app.threads.get(&env.thread_id).await
        }
        .map_err(ApiError::upstream)?;
        let outcome =
            thread_outcome(app, view.as_deref(), env, via, now, fresh, &mut burst_taken).await;
        // The sender uses the key version after the newest one we see: they
        // just rotated, and GraphQL's index hasn't caught up with the chain.
        let ahead = view
            .as_ref()
            .is_some_and(|v| v.latest_key_version().map_or(0, |l| l + 1) == env.key_version);
        match outcome {
            Err(e) if !fresh && matches!(e.code, "not_member" | "wrong_gateway" | "stale_key") => {
                fresh = true
            }
            Err(e) if e.code == "stale_key" && ahead => match waits.next() {
                Some(ms) => tokio::time::sleep(std::time::Duration::from_millis(ms)).await,
                None => return Err(e),
            },
            Err(e) => return Err(e),
            Ok(()) => {
                let v = view.expect("checked");
                return Ok(ThreadChecked {
                    term: v.term,
                    tags: v.tags(&env.sender),
                    burst_taken,
                });
            }
        }
    }
}

async fn thread_outcome(
    app: &AppState,
    view: Option<&ThreadView>,
    env: &voidwire_msg_protocol::Envelope,
    via: Option<&Address>,
    now: u64,
    fresh: bool,
    burst_taken: &mut bool,
) -> ApiResult<()> {
    let Some(t) = view else {
        return Err(ApiError::not_member(format!(
            "no Thread object {}",
            hex0x(&env.thread_id)
        )));
    };
    if t.home != app.cfg.gateway_id {
        return Err(
            ApiError::wrong_gateway("this thread's home is another gateway")
                .with("home_gateway", hex0x(&t.home)),
        );
    }
    if let Scope::Unsupported(s) = &t.scope {
        return Err(ApiError::unsupported(format!("thread scope {s:?}")));
    }
    let stake = matches!(t.scope, Scope::OuStake(_));
    if via.is_some() && !stake {
        return Err(ApiError::unsupported(format!(
            "via names a route into an ou-stake thread; this thread's scope is {:?}",
            t.thread.scope
        )));
    }
    // A membership read here costs Sui reads, and anyone can ask for one:
    // the sender's burst limit comes first (spec 7.2).
    if stake && !*burst_taken {
        app.limiter.take_burst(&env.sender, now).map_err(refused)?;
        *burst_taken = true;
    }
    if let Some(why) = app
        .threads
        .not_member(t, &env.sender, via, fresh)
        .await
        .map_err(ApiError::upstream)?
    {
        return Err(ApiError::not_member(why));
    }
    check_key(app, t, env.key_version, now, fresh).await
}

fn refused(r: crate::limits::Refused) -> ApiError {
    use crate::limits::Refused;
    match r {
        Refused::Messages { retry_after_s } => {
            ApiError::rate_limited("too many messages from this address", retry_after_s)
        }
        Refused::DailyMessages { retry_after_s } => ApiError::rate_limited(
            "daily message quota used up for this address",
            retry_after_s,
        ),
        Refused::Bytes { retry_after_s } => {
            ApiError::rate_limited("daily byte quota used up for this address", retry_after_s)
        }
        Refused::ThreadMessages { retry_after_s } => {
            ApiError::rate_limited("too many messages in this thread", retry_after_s)
        }
    }
}

/// Step 8 on an `ou-stake` thread: any key version that holds a key and
/// isn't stale, or is stale within the 5-minute grace (ADR 0001).
async fn check_stake_key(app: &AppState, t: &ThreadView, kv: u32, fresh: bool) -> ApiResult<()> {
    let Some(latest) = t.latest_key_version() else {
        return Err(ApiError::stale_key(
            "the thread has no key yet; rotate the key first",
        ));
    };
    match app
        .threads
        .stake_key_refusal(t, kv, fresh)
        .await
        .map_err(ApiError::upstream)?
    {
        None => Ok(()),
        Some(why) => Err(ApiError::stale_key(format!(
            "{why}; send under a newer key version, or rotate the key"
        ))
        .with("latest_key_version", latest)),
    }
}

/// Step 6: the latest key version, or the one before it for 60 seconds
/// after a rotation. A version with no key (written by `leave`) can't be
/// used. An `ou-stake` thread has its own rule.
async fn check_key(
    app: &AppState,
    t: &ThreadView,
    kv: u32,
    now: u64,
    fresh: bool,
) -> ApiResult<()> {
    if matches!(t.scope, Scope::OuStake(_)) {
        return check_stake_key(app, t, kv, fresh).await;
    }
    let Some(latest) = t.latest_key_version() else {
        return Err(ApiError::stale_key(
            "the thread has no key yet; rotate the key first",
        ));
    };
    // A member left or was removed: nothing is accepted until rotate_key.
    if t.thread.rotation_due {
        return Err(ApiError::stale_key("a member left; rotate the key first")
            .with("latest_key_version", latest));
    }
    // An OU removed board members since the latest key was made.
    if let Some(why) = app
        .threads
        .ou_staleness(t, latest, fresh)
        .await
        .map_err(ApiError::upstream)?
    {
        return Err(ApiError::stale_key(format!("{why}; rotate the key first"))
            .with("latest_key_version", latest));
    }
    let get = |v: u32| async move {
        app.threads
            .key_version(t, v)
            .await
            .map_err(ApiError::upstream)
    };
    let usable =
        |k: Option<voidwire_msg_chain::objects::KeyVersion>| k.is_some_and(|k| k.has_key());
    if kv == latest {
        if usable(get(latest).await?) {
            return Ok(());
        }
        return Err(ApiError::stale_key(format!(
            "key version {kv} has no key; rotate the key first"
        ))
        .with("latest_key_version", latest));
    }
    if kv + 1 == latest {
        if let Some(newest) = get(latest).await? {
            if now <= newest.created_at_ms + 60_000 && usable(get(kv).await?) {
                return Ok(());
            }
        }
    }
    Err(
        ApiError::stale_key(format!("key version {kv} is stale; the latest is {latest}"))
            .with("latest_key_version", latest),
    )
}

async fn ingest(app: &AppState, headers: &HeaderMap, body: &[u8]) -> ApiResult<Accepted> {
    let now = now_ms();
    let limits = &app.cfg.raw.limits;
    let (json_part, chunks) = split_body(headers, body)?;
    let submit: Submit = serde_json::from_slice(json_part)
        .map_err(|e| ApiError::malformed(format!("submission: {e}")))?;
    let raw = from_b64url(&submit.envelope)
        .map_err(|_| ApiError::malformed("envelope is not base64url"))?;

    // 1. Decode and check what's accepted, and sizes.
    if raw.len() as u64 > limits.max_envelope_bytes {
        return Err(ApiError::too_large(format!(
            "envelope is {} bytes; the limit is {}",
            raw.len(),
            limits.max_envelope_bytes
        )));
    }
    let bundle_bytes = raw.len() as u64 + chunks.iter().map(|c| c.len() as u64).sum::<u64>();
    if bundle_bytes > limits.max_bundle_bytes {
        return Err(ApiError::too_large(format!(
            "bundle is {bundle_bytes} bytes; the limit is {}",
            limits.max_bundle_bytes
        )));
    }
    let e = EnvelopeBytes::decode(raw).map_err(|x| match x {
        EnvelopeError::UnsupportedVersion(v) => {
            ApiError::unsupported(format!("envelope version {v}"))
        }
        EnvelopeError::Malformed(m) => ApiError::malformed(format!("envelope: {m}")),
    })?;
    let env = &e.envelope;
    let via_ok = app.threads.stake_enabled();
    check_header(env, via_ok)?;
    let via = if via_ok {
        via_of(&env.ext).map_err(|x| match x {
            ViaError::Unsupported(_) => ApiError::unsupported(x.to_string()),
            _ => ApiError::malformed(x.to_string()),
        })?
    } else {
        None
    };
    if chunks.len() != env.chunks.len() {
        return Err(ApiError::bad_chunk(format!(
            "envelope lists {} chunks; the bundle has {}",
            env.chunks.len(),
            chunks.len()
        )));
    }
    if env.gateway != app.cfg.gateway_id {
        return Err(ApiError::wrong_gateway(format!(
            "envelope names gateway {}",
            hex0x(&env.gateway)
        ))
        .with("home_gateway", hex0x(&env.gateway)));
    }

    // 2. The exact bytes again: answered before the clock check, so an old
    // envelope's resend still gets its position.
    let envelope_digest = blake2b256(&[&e.raw]);
    let prior = existing(app, &env.msg_id).await?;
    if let Some(x) = &prior {
        if x.envelope_digest == envelope_digest {
            return Err(duplicate(&env.msg_id, &env.sender, *x));
        }
    }

    // 3. Clock.
    if env.created_at_ms.abs_diff(now) > app.cfg.clock_skew.as_millis() as u64 {
        return Err(ApiError::expired(
            "created_at_ms is more than 5 minutes from the gateway's clock",
        ));
    }

    // 4. Signature and delegation, then chunks against their signed digests.
    app.verifier.envelope(&e, now).await?;
    for (i, (part, info)) in chunks.iter().zip(&env.chunks).enumerate() {
        if part.len() as u64 != info.size as u64 {
            return Err(ApiError::bad_chunk(format!(
                "chunk {i} is {} bytes; the envelope says {}",
                part.len(),
                info.size
            )));
        }
        if chunk_digest(part) != info.digest {
            return Err(ApiError::bad_chunk(format!(
                "chunk {i} doesn't match its digest"
            )));
        }
        match decode_record(part) {
            Ok(Body::Chunk(c)) if c.msg_id == env.msg_id && c.index as usize == i => {}
            _ => {
                return Err(ApiError::bad_chunk(format!(
                    "chunk {i} isn't a chunk record for this message at index {i}"
                )))
            }
        }
    }

    // 5. The msg_id in another envelope: a re-signed resend, or another
    // sender's.
    if let Some(x) = prior {
        return Err(duplicate(&env.msg_id, &env.sender, x));
    }

    // 6, 7, 8. Home gateway, membership, key version. Filter tags (spec
    // 5.7) come from verified data only.
    let ThreadChecked {
        term,
        tags,
        burst_taken,
    } = check_thread(app, env, via.as_ref(), now).await?;

    // 9. Quotas: the sender's, then the thread's (spec 7.7).
    let remaining = if burst_taken {
        app.limiter.take_daily(&env.sender, bundle_bytes, now)
    } else {
        app.limiter.take(&env.sender, bundle_bytes, now)
    }
    .map_err(refused)?;
    app.limiter
        .take_thread(&env.thread_id, now)
        .map_err(refused)?;

    // 10. Assign seq, commit, publish.
    let position = match commit(app, &e, &envelope_digest, term, &chunks, &tags, now).await? {
        Ok(p) => p,
        Err(()) => {
            let x = existing(app, &env.msg_id)
                .await?
                .ok_or_else(|| ApiError::internal("msg_id conflict without a row"))?;
            return Err(duplicate(&env.msg_id, &env.sender, x));
        }
    };
    app.metrics
        .accepted_bytes
        .fetch_add(bundle_bytes, std::sync::atomic::Ordering::Relaxed);
    app.hub.wake.notify_one();
    app.sealer_wake.notify_one();
    Ok(Accepted {
        msg_id: env.msg_id,
        position,
        received_at_ms: now,
        remaining: Some(remaining),
    })
}

/// Commits the message and its feed item in one transaction. `Err(())`
/// means another request committed the same msg_id first.
async fn commit(
    app: &AppState,
    e: &EnvelopeBytes,
    envelope_digest: &Digest,
    term: u32,
    chunks: &[&[u8]],
    tags: &[Digest],
    now: u64,
) -> ApiResult<Result<Position, ()>> {
    let env = &e.envelope;
    let mut c = app.db.get().await?;
    let tx = c.transaction().await?;
    let seq: i64 = tx
        .query_one(
            "INSERT INTO thread_terms (thread_id, term, last_seq) VALUES ($1, $2, 1) \
             ON CONFLICT (thread_id, term) DO UPDATE SET last_seq = thread_terms.last_seq + 1 RETURNING last_seq",
            &[&&env.thread_id[..], &(term as i64)],
        )
        .await?
        .get(0);
    let position = Position {
        term,
        seq: seq as u64,
    };
    let record = message_record(&StoredMessage {
        envelope: e.raw.clone(),
        gateway: app.cfg.gateway_id,
        term,
        seq: seq as u64,
        received_at_ms: now,
        ext: vec![],
    });
    let chunk_sizes: Vec<u8> = chunks
        .iter()
        .flat_map(|c| (c.len() as u32).to_le_bytes())
        .collect();
    let tag_bytes: Vec<u8> = tags.concat();
    let inserted = tx
        .execute(
            "INSERT INTO messages (msg_id, sender, envelope_digest, thread_id, term, seq, reply_to, received_at_ms, record, chunk_sizes, tags, feed_id) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0) ON CONFLICT (msg_id) DO NOTHING",
            &[
                &&env.msg_id[..],
                &&env.sender[..],
                &&envelope_digest[..],
                &&env.thread_id[..],
                &(term as i64),
                &seq,
                &env.reply_to.as_ref().map(|r| &r[..]),
                &(now as i64),
                &record,
                &chunk_sizes,
                &tag_bytes,
            ],
        )
        .await?;
    if inserted == 0 {
        return Ok(Err(()));
    }
    for (i, ch) in chunks.iter().enumerate() {
        tx.execute(
            "INSERT INTO chunks (msg_id, idx, record) VALUES ($1, $2, $3)",
            &[&&env.msg_id[..], &(i as i32), ch],
        )
        .await?;
    }
    let item = NewItem {
        subject: subjects::thread_msg(&app.cfg.gateway_id, &env.thread_id),
        thread_id: Some(env.thread_id),
        data: json!({
            "position": position.to_string(),
            "record": b64url(&record),
            "chunks": chunks.iter().map(|c| c.len()).collect::<Vec<_>>(),
        }),
    };
    // Last: the feed counter's row lock is held until commit.
    let feed_id = feed::append(&tx, &[item], now).await? as i64;
    tx.execute(
        "UPDATE messages SET feed_id = $1 WHERE msg_id = $2",
        &[&feed_id, &&env.msg_id[..]],
    )
    .await?;
    tx.commit().await?;
    Ok(Ok(position))
}
