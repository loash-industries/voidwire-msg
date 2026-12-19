//! Walrus over HTTP: the publisher's quilt API for writes, the aggregator for
//! reads. The publisher encodes the quilt, registers and certifies it, and
//! sends the Blob object to the gateway's sealer address, so the gateway
//! never links the Walrus SDK.

use crate::http::Http;
use crate::Error;
use serde_json::Value;
use std::time::Duration;
use voidwire_msg_protocol::encoding::{from_b64url, hex0x, parse_address};
use voidwire_msg_protocol::{Address, BlobId};

pub const TESTNET_PUBLISHER: &str = "https://publisher.walrus-testnet.walrus.space";
pub const TESTNET_AGGREGATOR: &str = "https://aggregator.walrus-testnet.walrus.space";

#[derive(Clone)]
pub struct Publisher {
    http: Http,
    url: String,
}

#[derive(Debug, Clone)]
pub struct StoredQuilt {
    pub blob_id: BlobId,
    /// Walrus's base64url form of the blob ID.
    pub blob_id_text: String,
    /// The new Blob object. `None` if Walrus already had this blob certified.
    pub blob_object_id: Option<Address>,
    /// The blob's unencoded size, when Walrus created a new Blob object.
    pub size: Option<u64>,
    pub end_epoch: u32,
    /// (patch identifier, QuiltPatchId).
    pub patches: Vec<(String, String)>,
}

/// Decodes Walrus's base64url blob ID into its 32 bytes.
pub fn parse_blob_id(s: &str) -> Result<BlobId, Error> {
    from_b64url(s)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| Error::Decode(format!("blob ID {s}")))
}

fn multipart(boundary: &str, parts: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut body = Vec::with_capacity(
        parts
            .iter()
            .map(|(n, b)| b.len() + n.len() * 2 + 160)
            .sum::<usize>()
            + 64,
    );
    for (name, bytes) in parts {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

impl Publisher {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            http: Http::new(Duration::from_secs(300)),
            url: url.into().trim_end_matches('/').to_string(),
        }
    }

    /// Stores patches as one quilt. Identifiers are patch names; they must
    /// not contain `"` or CR/LF, which Voidwire Msg names never do.
    pub async fn store_quilt(
        &self,
        patches: &[(String, Vec<u8>)],
        epochs: u32,
        send_to: Option<&Address>,
    ) -> Result<StoredQuilt, Error> {
        if patches.iter().any(|(n, _)| n.contains(['"', '\r', '\n'])) {
            return Err(Error::Walrus(
                "patch identifier contains a forbidden character".into(),
            ));
        }
        let mut rnd = [0u8; 16];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut rnd)
            .map_err(|_| Error::Walrus("no randomness".into()))?;
        let boundary = format!(
            "voidwire-msg-{}",
            voidwire_msg_protocol::encoding::hex(&rnd)
        );
        // Permanent, so the gateway can't delete a quilt before its end epoch.
        let mut url = format!(
            "{}/v1/quilts?epochs={epochs}&permanent=true&quilt_version=V1",
            self.url
        );
        if let Some(a) = send_to {
            url.push_str(&format!("&send_object_to={}", hex0x(a)));
        }
        let ctype = format!("multipart/form-data; boundary={boundary}");
        let resp = self
            .http
            .send(
                http::Method::PUT,
                &url,
                &[("content-type", ctype.as_str())],
                multipart(&boundary, patches),
            )
            .await?;
        if resp.status != 200 {
            return Err(Error::Status(
                resp.status,
                String::from_utf8_lossy(&resp.body)
                    .chars()
                    .take(500)
                    .collect(),
            ));
        }
        let v: Value = serde_json::from_slice(&resp.body)
            .map_err(|e| Error::Decode(format!("publisher response: {e}")))?;
        parse_store_result(&v)
    }
}

fn parse_store_result(v: &Value) -> Result<StoredQuilt, Error> {
    let bad = |m: &str| Error::Decode(format!("publisher response: {m}"));
    let r = &v["blobStoreResult"];
    let (blob_id_text, blob_object_id, end_epoch, size) = if let Some(nc) = r.get("newlyCreated") {
        let o = nc
            .get("blobObject")
            .or_else(|| nc.get("blob_object"))
            .ok_or_else(|| bad("blobObject"))?;
        let id = o["id"].as_str().ok_or_else(|| bad("blobObject.id"))?;
        (
            o["blobId"]
                .as_str()
                .ok_or_else(|| bad("blobId"))?
                .to_string(),
            Some(parse_address(id).map_err(|e| bad(&e.to_string()))?),
            o["storage"]["endEpoch"]
                .as_u64()
                .ok_or_else(|| bad("storage.endEpoch"))? as u32,
            o["size"].as_u64(),
        )
    } else if let Some(ac) = r.get("alreadyCertified") {
        let id = ac
            .get("blobId")
            .or_else(|| ac.get("blob_id"))
            .and_then(Value::as_str)
            .ok_or_else(|| bad("blobId"))?;
        let end = ac
            .get("endEpoch")
            .or_else(|| ac.get("end_epoch"))
            .and_then(Value::as_u64)
            .ok_or_else(|| bad("endEpoch"))?;
        (id.to_string(), None, end as u32, None)
    } else {
        return Err(bad("unknown blobStoreResult"));
    };
    let patches = v["storedQuiltBlobs"]
        .as_array()
        .ok_or_else(|| bad("storedQuiltBlobs"))?
        .iter()
        .map(|p| {
            Some((
                p["identifier"].as_str()?.to_string(),
                p["quiltPatchId"].as_str()?.to_string(),
            ))
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| bad("storedQuiltBlobs entry"))?;
    Ok(StoredQuilt {
        blob_id: parse_blob_id(&blob_id_text)?,
        blob_id_text,
        blob_object_id,
        end_epoch,
        size,
        patches,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A real response from the testnet publisher (1.62.0), with ~meta,
    /// ~dir.0 and identifiers starting with '-' and '_'.
    const RESPONSE: &str = r#"{"blobStoreResult":{"newlyCreated":{"blobObject":{"id":"0xca5c4f519f314965157ebe4110c0d213ef15dde1a078c78f1154ff4581b271b2","registeredEpoch":614,"blobId":"mqTyr6PWWzjur9MVCDH2muJkTf9tC7mE8DZ49jnSuy4","size":445556,"encodingType":"RS2","certifiedEpoch":null,"storage":{"id":"0xd4124658bf61ce3ec7830998237098225df916c72fad35ce41eafade6a6a7494","startEpoch":614,"endEpoch":615,"storageSize":66034000},"deletable":false},"resourceOperation":{"registerFromScratch":{"encodedLength":66034000,"epochsAhead":1}},"cost":1001763}},"storedQuiltBlobs":[{"identifier":"-AbCdEfGhIjKlMnOpQrStU","quiltPatchId":"mqTyr6PWWzjur9MVCDH2muJkTf9tC7mE8DZ49jnSuy4BAQACAA","range":[1,2]},{"identifier":"_AbCdEfGhIjKlMnOpQrStU.0","quiltPatchId":"mqTyr6PWWzjur9MVCDH2muJkTf9tC7mE8DZ49jnSuy4BAgADAA","range":[2,3]},{"identifier":"~dir.0","quiltPatchId":"mqTyr6PWWzjur9MVCDH2muJkTf9tC7mE8DZ49jnSuy4BAwAEAA","range":[3,4]},{"identifier":"~meta","quiltPatchId":"mqTyr6PWWzjur9MVCDH2muJkTf9tC7mE8DZ49jnSuy4BBAAFAA","range":[4,5]}]}"#;

    #[test]
    fn parses_real_publisher_response() {
        let s = parse_store_result(&serde_json::from_str(RESPONSE).unwrap()).unwrap();
        assert_eq!(
            s.blob_id_text,
            "mqTyr6PWWzjur9MVCDH2muJkTf9tC7mE8DZ49jnSuy4"
        );
        assert_eq!(s.end_epoch, 615);
        assert_eq!(s.size, Some(445556));
        assert_eq!(s.patches.len(), 4);
        assert_eq!(
            s.patches[3],
            (
                "~meta".into(),
                "mqTyr6PWWzjur9MVCDH2muJkTf9tC7mE8DZ49jnSuy4BBAAFAA".into()
            )
        );
        assert!(s.blob_object_id.is_some());
    }
}
