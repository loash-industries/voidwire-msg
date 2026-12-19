//! API errors (spec 7.2): an HTTP status and a body
//! `{ "error": { "code", "message", ...extra } }`.

use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    /// Extra fields inside `error`.
    pub extra: Map<String, Value>,
    /// Fields at the top level of the body, beside `error`.
    pub top: Map<String, Value>,
    pub retry_after_s: Option<u64>,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            extra: Map::new(),
            top: Map::new(),
            retry_after_s: None,
        }
    }
    pub fn with(mut self, k: &str, v: impl Into<Value>) -> Self {
        self.extra.insert(k.into(), v.into());
        self
    }

    pub fn malformed(m: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "malformed", m)
    }
    pub fn bad_chunk(m: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_chunk", m)
    }
    pub fn unsupported(m: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "unsupported", m)
    }
    pub fn bad_signature(m: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "bad_signature", m)
    }
    pub fn expired(m: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "expired", m)
    }
    pub fn not_member(m: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "not_member", m)
    }
    pub fn wrong_gateway(m: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, "wrong_gateway", m)
    }
    pub fn too_large(m: impl Into<String>) -> Self {
        Self::new(StatusCode::PAYLOAD_TOO_LARGE, "too_large", m)
    }
    pub fn stale_key(m: impl Into<String>) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, "stale_key", m)
    }
    pub fn rate_limited(m: impl Into<String>, retry_after_s: u64) -> Self {
        let mut e = Self::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", m);
        e.retry_after_s = Some(retry_after_s.max(1));
        e
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", m)
    }
    pub fn internal(m: impl std::fmt::Display) -> Self {
        tracing::error!("internal error: {m}");
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "internal error",
        )
    }
    /// A Sui or Walrus dependency failed: retryable.
    pub fn upstream(m: impl std::fmt::Display) -> Self {
        tracing::warn!("upstream error: {m}");
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "paused",
            format!("upstream unavailable: {m}"),
        )
    }

    pub fn body(&self) -> Value {
        let mut err = Map::new();
        err.insert("code".into(), self.code.into());
        err.insert("message".into(), self.message.clone().into());
        for (k, v) in &self.extra {
            err.insert(k.clone(), v.clone());
        }
        let mut top = self.top.clone();
        top.insert("error".into(), Value::Object(err));
        Value::Object(top)
    }
}

impl From<tokio_postgres::Error> for ApiError {
    fn from(e: tokio_postgres::Error) -> Self {
        ApiError::internal(format!("database: {}", crate::db::describe(&e)))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut r = (self.status, axum::Json(self.body())).into_response();
        if let Some(s) = self.retry_after_s {
            r.headers_mut().insert("retry-after", HeaderValue::from(s));
        }
        r
    }
}

/// `{ "op": "error", ... }` for WebSocket frames.
pub fn ws_error(code: &str, message: &str) -> Value {
    json!({ "op": "error", "code": code, "message": message })
}

pub type ApiResult<T> = Result<T, ApiError>;
