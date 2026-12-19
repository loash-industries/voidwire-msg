//! A minimal HTTPS client on hyper, enough for JSON POSTs and multipart PUTs.

use crate::Error;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use std::time::Duration;

#[derive(Clone)]
pub struct Http {
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
    timeout: Duration,
}

pub struct Response {
    pub status: u16,
    pub body: Bytes,
}

impl Http {
    // rustls deprecates the ring provider because it has no post-quantum key
    // exchange. aws-lc-rs has one but needs cmake and a C toolchain, which
    // would double the build; classical ECDHE is fine for reaching public
    // Sui and Walrus endpoints.
    #[allow(deprecated)]
    pub fn new(timeout: Duration) -> Self {
        let connector = hyper_rustls::HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(rustls::crypto::ring::default_provider())
            .expect("ring supports the default protocol versions")
            .https_or_http()
            .enable_http1()
            .build();
        Self {
            client: Client::builder(TokioExecutor::new()).build(connector),
            timeout,
        }
    }

    pub async fn send(
        &self,
        method: http::Method,
        url: &str,
        headers: &[(&str, &str)],
        body: Vec<u8>,
    ) -> Result<Response, Error> {
        let mut req = http::Request::builder().method(method).uri(url);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let req = req
            .body(Full::new(Bytes::from(body)))
            .map_err(|e| Error::Http(format!("{url}: {e}")))?;
        let fut = async {
            let resp = self
                .client
                .request(req)
                .await
                .map_err(|e| Error::Http(format!("{url}: {e}")))?;
            let status = resp.status().as_u16();
            let body = resp
                .into_body()
                .collect()
                .await
                .map_err(|e| Error::Http(format!("{url}: {e}")))?
                .to_bytes();
            Ok(Response { status, body })
        };
        tokio::time::timeout(self.timeout, fut)
            .await
            .map_err(|_| Error::Http(format!("{url}: timed out after {:?}", self.timeout)))?
    }

    pub async fn post_json(
        &self,
        url: &str,
        body: &serde_json::Value,
    ) -> Result<serde_json::Value, Error> {
        let resp = self
            .send(
                http::Method::POST,
                url,
                &[
                    ("content-type", "application/json"),
                    ("accept", "application/json"),
                ],
                body.to_string().into_bytes(),
            )
            .await?;
        if resp.status / 100 != 2 {
            return Err(Error::Status(
                resp.status,
                String::from_utf8_lossy(&resp.body)
                    .chars()
                    .take(500)
                    .collect(),
            ));
        }
        serde_json::from_slice(&resp.body).map_err(|e| Error::Decode(format!("{url}: {e}")))
    }
}
