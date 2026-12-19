//! `/v1/stream` (spec 7.2): authenticated live messages per thread.
//!
//! Frames are handled strictly in order: the auth frame is checked in full
//! before the next frame is read, so a subscribe sent straight after auth
//! waits for it. The connection subscribes to the feed broadcast before it
//! replays from the database, and skips live messages at or before the
//! last position it sent for that thread.
//!
//! Every `[sui] ou_refresh` the connection checks the reader against each
//! subscribed thread again, and drops the ones they've left, with an error
//! frame naming the thread (spec 6.1).

use crate::api::{check_reader, message_json, page_after};
use crate::app::{now_ms, AppState};
use crate::error::ws_error;
use crate::feed::{send_text, FeedItem, Gauge};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::broadcast;
use voidwire_msg_protocol::encoding::{hex0x, parse_address};
use voidwire_msg_protocol::{Address, Position, WS_SUBPROTOCOL};

const MAX_THREADS: usize = 1000;

pub async fn stream_ws(State(app): State<AppState>, ws: WebSocketUpgrade) -> Response {
    ws.protocols([WS_SUBPROTOCOL])
        .max_message_size(256 * 1024)
        .on_upgrade(move |s| conn(app, s))
}

async fn next_text(socket: &mut WebSocket) -> Option<String> {
    loop {
        match socket.recv().await? {
            Ok(Message::Text(t)) => return Some(t.to_string()),
            Ok(Message::Close(_)) | Err(_) => return None,
            Ok(_) => continue,
        }
    }
}

async fn close_with(mut socket: WebSocket, code: &str, message: &str) {
    let _ = send_text(&mut socket, ws_error(code, message).to_string()).await;
    let _ = socket.send(Message::Close(None)).await;
}

async fn conn(app: AppState, mut socket: WebSocket) {
    let _g = Gauge::up(&app.metrics.stream_clients);

    // The first frame authenticates, within 10 seconds.
    let first = match tokio::time::timeout(Duration::from_secs(10), next_text(&mut socket)).await {
        Ok(Some(t)) => t,
        Ok(None) => return,
        Err(_) => return close_with(socket, "expired", "no auth frame within 10 seconds").await,
    };
    let frame: Value = serde_json::from_str(&first).unwrap_or(Value::Null);
    let (Some("auth"), Some(auth)) = (frame["op"].as_str(), frame["auth"].as_str()) else {
        return close_with(
            socket,
            "malformed",
            "the first frame must be {\"op\":\"auth\"}",
        )
        .await;
    };
    let who = match app
        .verifier
        .request(
            auth,
            &app.cfg.gateway_id,
            "GET",
            "/v1/stream",
            b"",
            now_ms(),
        )
        .await
    {
        Ok(w) => w,
        Err(e) => return close_with(socket, e.code, &e.message).await,
    };
    if !send_text(
        &mut socket,
        json!({ "op": "ready", "gateway": app.gateway_hex }).to_string(),
    )
    .await
    {
        return;
    }

    let (mut rx, _) = app.hub.subscribe();
    // Subscribed threads, and the last position sent for each.
    let mut subs: HashMap<Address, Option<Position>> = HashMap::new();
    let mut recheck = tokio::time::interval_at(
        tokio::time::Instant::now() + app.cfg.ou_refresh,
        app.cfg.ou_refresh,
    );
    recheck.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = recheck.tick() => {
                if !recheck_subs(&app, &mut socket, &who, &mut subs).await { break }
            }
            text = next_text(&mut socket) => {
                let Some(text) = text else { break };
                let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                    if !send_text(&mut socket, ws_error("malformed", "frames are JSON").to_string()).await { break }
                    continue;
                };
                let ok = match frame["op"].as_str() {
                    Some("subscribe") => subscribe(&app, &mut socket, &who, &frame, &mut subs).await,
                    Some("unsubscribe") => {
                        for t in frame["threads"].as_array().into_iter().flatten().filter_map(|t| t.as_str()) {
                            if let Ok(a) = parse_address(t) { subs.remove(&a); }
                        }
                        true
                    }
                    Some("ping") => send_text(&mut socket, json!({ "op": "pong", "id": frame["id"] }).to_string()).await,
                    _ => true,
                };
                if !ok { break }
            }
            item = rx.recv() => {
                let ok = match item {
                    Ok(it) => forward(&mut socket, &it, &mut subs).await,
                    Err(broadcast::error::RecvError::Lagged(_)) => catch_up(&app, &mut socket, &mut subs).await,
                    Err(broadcast::error::RecvError::Closed) => false,
                };
                if !ok { break }
            }
        }
    }
}

async fn subscribe(
    app: &AppState,
    socket: &mut WebSocket,
    who: &Address,
    frame: &Value,
    subs: &mut HashMap<Address, Option<Position>>,
) -> bool {
    let mut accepted = Vec::new();
    for t in frame["threads"].as_array().into_iter().flatten() {
        let id_text = t["thread_id"].as_str().unwrap_or("");
        let Ok(thread) = parse_address(id_text) else {
            if !send_text(socket, json!({ "op": "error", "code": "malformed", "message": "thread_id is 0x hex", "thread_id": id_text }).to_string()).await {
                return false;
            }
            continue;
        };
        if subs.len() >= MAX_THREADS && !subs.contains_key(&thread) {
            if !send_text(socket, json!({ "op": "error", "code": "rate_limited", "message": "too many threads on one connection", "thread_id": hex0x(&thread) }).to_string()).await {
                return false;
            }
            continue;
        }
        if let Err(e) = check_reader(app, &thread, who).await {
            if !send_text(socket, json!({ "op": "error", "code": e.code, "message": e.message, "thread_id": hex0x(&thread) }).to_string()).await {
                return false;
            }
            continue;
        }
        // Without `after`, live only.
        let mut last = None;
        if let Some(after) = t["after"].as_str() {
            let Ok(mut cursor) = after.parse::<Position>() else {
                if !send_text(socket, json!({ "op": "error", "code": "malformed", "message": "after is a term.seq position", "thread_id": hex0x(&thread) }).to_string()).await {
                    return false;
                }
                continue;
            };
            last = Some(cursor);
            loop {
                let page = match page_after(app, &thread, cursor, 200).await {
                    Ok(p) => p,
                    Err(e) => {
                        let _ = send_text(socket, ws_error(e.code, &e.message).to_string()).await;
                        break;
                    }
                };
                for r in &page {
                    let mut f = message_json(r);
                    f["op"] = "message".into();
                    f["thread_id"] = hex0x(&thread).into();
                    if !send_text(socket, f.to_string()).await {
                        return false;
                    }
                    cursor = r.position;
                    last = Some(cursor);
                }
                if page.len() < 200 {
                    break;
                }
            }
        }
        subs.insert(thread, last);
        accepted.push(hex0x(&thread));
    }
    send_text(
        socket,
        json!({ "op": "subscribed", "threads": accepted }).to_string(),
    )
    .await
}

/// Checks the reader against each subscribed thread again. A thread they're
/// no longer a member of, or whose scope can't be checked, is dropped. One
/// that can't be read right now is kept until the next round.
async fn recheck_subs(
    app: &AppState,
    socket: &mut WebSocket,
    who: &Address,
    subs: &mut HashMap<Address, Option<Position>>,
) -> bool {
    let threads: Vec<Address> = subs.keys().copied().collect();
    for thread in threads {
        let Err(e) = check_reader(app, &thread, who).await else {
            continue;
        };
        if !matches!(e.code, "not_member" | "unsupported") {
            continue;
        }
        subs.remove(&thread);
        let message = format!("{}; unsubscribed", e.message);
        if !send_text(socket, json!({ "op": "error", "code": e.code, "message": message, "thread_id": hex0x(&thread) }).to_string()).await {
            return false;
        }
    }
    true
}

async fn forward(
    socket: &mut WebSocket,
    it: &FeedItem,
    subs: &mut HashMap<Address, Option<Position>>,
) -> bool {
    let Some(thread) = it.thread_id else {
        return true;
    };
    let Some(last) = subs.get_mut(&thread) else {
        return true;
    };
    if it.subject.ends_with(".msg") {
        let Some(pos) = it.data["position"]
            .as_str()
            .and_then(|p| p.parse::<Position>().ok())
        else {
            return true;
        };
        if last.is_some_and(|l| pos <= l) {
            return true;
        }
        *last = Some(pos);
        let f = json!({
            "op": "message",
            "thread_id": hex0x(&thread),
            "position": pos.to_string(),
            "status": "accepted",
            "record": it.data["record"],
        });
        send_text(socket, f.to_string()).await
    } else if it.subject.ends_with(".sealed") {
        let mut f = it.data.clone();
        f["op"] = "sealed".into();
        f["thread_id"] = hex0x(&thread).into();
        send_text(socket, f.to_string()).await
    } else {
        true
    }
}

/// After the broadcast dropped items, re-reads each thread from its last
/// sent position. Live-only threads with nothing sent yet can't be caught
/// up and are told so.
async fn catch_up(
    app: &AppState,
    socket: &mut WebSocket,
    subs: &mut HashMap<Address, Option<Position>>,
) -> bool {
    let threads: Vec<(Address, Option<Position>)> = subs.iter().map(|(k, v)| (*k, *v)).collect();
    for (thread, last) in threads {
        let Some(mut cursor) = last else {
            if !send_text(socket, json!({ "op": "error", "code": "lagged", "message": "messages may have been missed; resubscribe with after", "thread_id": hex0x(&thread) }).to_string()).await {
                return false;
            }
            continue;
        };
        loop {
            let Ok(page) = page_after(app, &thread, cursor, 200).await else {
                return false;
            };
            for r in &page {
                let mut f = message_json(r);
                f["op"] = "message".into();
                f["thread_id"] = hex0x(&thread).into();
                if !send_text(socket, f.to_string()).await {
                    return false;
                }
                cursor = r.position;
            }
            if page.len() < 200 {
                break;
            }
        }
        subs.insert(thread, Some(cursor));
    }
    true
}
