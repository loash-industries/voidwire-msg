//! The gateway's own transactions against the shared package (spec 6.2):
//! minting its `GatewayCap` and announcing quilts with it.

use crate::graphql::{Event, Executed, Sui, SUI_COIN};
use crate::keys::Signer;
use crate::objects::{Blob, GatewayCap};
use crate::tx::{clock, transaction_digest, CallArg, ObjectRef, Ptb, TransactionData, TypeTag};
use crate::Error;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use voidwire_msg_protocol::bcs::Bcs;
use voidwire_msg_protocol::encoding::hex0x;
use voidwire_msg_protocol::{Address, BlobId};

/// A pure argument is capped at 16,384 bytes, so the filter goes in as
/// chunks that `announce` concatenates (spec 5.8).
pub const FILTER_CHUNK_BYTES: usize = 16_000;

/// Arguments to `gateway::announce` other than the cap and blob.
#[derive(Debug, Clone)]
pub struct Announce {
    pub quilt_seq: u64,
    pub prev_blob_id: Option<BlobId>,
    pub dir_buckets: u16,
    pub meta_version: u16,
    pub first_received_ms: u64,
    pub last_received_ms: u64,
    pub message_count: u32,
    pub filter_type: String,
    pub filter: Vec<u8>,
    /// BCS of `Vec<Extension>`, `[0]` (empty) in v1.
    pub ext: Vec<u8>,
}

/// A signed transaction, not yet executed.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub bytes: Vec<u8>,
    pub signature: Vec<u8>,
    pub digest: String,
}

pub struct GatewayChain {
    pub sui: Sui,
    signer: Arc<dyn Signer>,
    /// The package version to call. Types are named by the original ID.
    pub package_id: Address,
    pub gas_budget: u64,
    /// Newest refs seen for objects this key owns, from transaction effects.
    /// GraphQL can lag a transaction by a moment; effects can't.
    refs: Mutex<HashMap<Address, ObjectRef>>,
}

impl GatewayChain {
    pub fn new(sui: Sui, signer: Arc<dyn Signer>, package_id: Address, gas_budget: u64) -> Self {
        Self {
            sui,
            signer,
            package_id,
            gas_budget,
            refs: Mutex::new(HashMap::new()),
        }
    }

    pub fn address(&self) -> Address {
        self.signer.address()
    }

    fn newest(&self, r: ObjectRef) -> ObjectRef {
        let mut refs = self.refs.lock().unwrap();
        match refs.get(&r.id) {
            Some(c) if c.version > r.version => *c,
            _ => {
                refs.insert(r.id, r);
                r
            }
        }
    }

    /// The newest ref of an object this key owns.
    pub async fn owned_ref(&self, id: &Address) -> Result<ObjectRef, Error> {
        let o = self
            .sui
            .object(id)
            .await?
            .ok_or_else(|| Error::NotFound(hex0x(id)))?;
        Ok(self.newest(o.reference))
    }

    async fn gas_coin(&self) -> Result<ObjectRef, Error> {
        let coins = self.sui.coins(&self.address(), SUI_COIN).await?;
        let coin = coins
            .into_iter()
            .find(|c| c.balance >= self.gas_budget)
            .ok_or_else(|| {
                Error::Tx(format!(
                    "{} has no SUI coin holding the gas budget of {} MIST",
                    hex0x(&self.address()),
                    self.gas_budget
                ))
            })?;
        Ok(self.newest(coin.reference))
    }

    /// Builds and signs a transaction paying gas from this key. Returns its
    /// BCS, signature and digest, so a caller can save the digest before
    /// submitting.
    pub async fn prepare(&self, ptb: Ptb) -> Result<Prepared, Error> {
        let tx = TransactionData {
            ptb,
            sender: self.address(),
            gas_payment: vec![self.gas_coin().await?],
            gas_owner: self.address(),
            gas_price: self.sui.reference_gas_price().await?,
            gas_budget: self.gas_budget,
        };
        let bytes = tx.to_bcs();
        let signature = self.signer.sign_transaction(&bytes);
        Ok(Prepared {
            digest: transaction_digest(&bytes),
            bytes,
            signature,
        })
    }

    /// Executes a prepared transaction. A failed execution is an error, and
    /// still updates the refs it changed (gas at least).
    pub async fn submit(&self, p: &Prepared) -> Result<Executed, Error> {
        let out = self
            .sui
            .execute(&p.bytes, std::slice::from_ref(&p.signature))
            .await?;
        for c in &out.changed {
            self.newest(c.reference);
        }
        if !out.success {
            return Err(Error::Tx(format!(
                "{} failed: {}",
                out.digest,
                out.error.as_deref().unwrap_or("unknown error")
            )));
        }
        Ok(out)
    }

    pub async fn execute(&self, ptb: Ptb) -> Result<Executed, Error> {
        let p = self.prepare(ptb).await?;
        self.submit(&p).await
    }

    /// `gateway::mint(clock)`. Returns the new cap's ID, which is the gateway's ID.
    pub async fn mint_cap(&self) -> Result<(Address, String), Error> {
        let mut ptb = Ptb::default();
        let c = ptb.input(clock());
        ptb.move_call(self.package_id, "gateway", "mint", vec![], vec![c]);
        let out = self.execute(ptb).await?;
        let cap = out
            .changed
            .iter()
            .find(|c| c.created && c.type_repr.ends_with("::gateway::GatewayCap"))
            .ok_or_else(|| Error::Tx(format!("{}: no GatewayCap created", out.digest)))?;
        Ok((cap.reference.id, out.digest))
    }

    pub async fn read_cap(&self, id: &Address) -> Result<GatewayCap, Error> {
        let o = self
            .sui
            .object(id)
            .await?
            .ok_or_else(|| Error::NotFound(hex0x(id)))?;
        GatewayCap::from_bcs(&o.contents)
            .map_err(|e| Error::Decode(format!("GatewayCap {}: {e}", hex0x(id))))
    }

    /// Reads a Blob object. `None` until it's visible on chain.
    pub async fn read_blob(
        &self,
        id: &Address,
    ) -> Result<Option<(Blob, crate::graphql::Owner)>, Error> {
        let Some(o) = self.sui.object(id).await? else {
            return Ok(None);
        };
        let blob = Blob::from_bcs(&o.contents)
            .map_err(|e| Error::Decode(format!("Blob {}: {e}", hex0x(id))))?;
        self.newest(o.reference);
        Ok(Some((blob, o.owner)))
    }

    /// The Blob object this key owns for `blob_id`, if any. Walrus answers
    /// a second store of the same bytes with `alreadyCertified` and no
    /// object, so after a crash the sealer finds the first one here.
    pub async fn find_owned_blob(
        &self,
        walrus_package: &Address,
        blob_id: &BlobId,
    ) -> Result<Option<Address>, Error> {
        let ty = format!("{}::blob::Blob", hex0x(walrus_package));
        let mut cursor: Option<String> = None;
        for _ in 0..200 {
            let (page, next) = self
                .sui
                .owned_objects(&self.address(), &ty, cursor.as_deref())
                .await?;
            for (r, bcs) in page {
                if Blob::from_bcs(&bcs).is_ok_and(|b| b.blob_id == *blob_id) {
                    self.newest(r);
                    return Ok(Some(r.id));
                }
            }
            match next {
                Some(c) => cursor = Some(c),
                None => return Ok(None),
            }
        }
        Err(Error::Unsupported(
            "more than 10,000 Blob objects to search".into(),
        ))
    }

    /// The `gateway::announce(cap, blob, ..., clock)` call: emits
    /// `QuiltSealed` and moves the cap's head (spec 5.8, 6.2).
    pub async fn announce_ptb(
        &self,
        cap_id: &Address,
        blob_object_id: &Address,
        a: &Announce,
    ) -> Result<Ptb, Error> {
        let cap = self.owned_ref(cap_id).await?;
        let blob = self.owned_ref(blob_object_id).await?;
        let mut ptb = Ptb::default();
        let cap = ptb.input(CallArg::ImmOrOwned(cap));
        let blob = ptb.input(CallArg::ImmOrOwned(blob));
        let quilt_seq = ptb.pure(&a.quilt_seq);
        let prev = ptb.pure(&a.prev_blob_id);
        let dir_buckets = ptb.pure(&a.dir_buckets);
        let meta_version = ptb.pure(&a.meta_version);
        let first = ptb.pure(&a.first_received_ms);
        let last = ptb.pure(&a.last_received_ms);
        let count = ptb.pure(&a.message_count);
        let filter_type = ptb.pure(&a.filter_type);
        let chunks: Vec<_> = a
            .filter
            .chunks(FILTER_CHUNK_BYTES)
            .map(|c| ptb.pure(&c.to_vec()))
            .collect();
        let filter = ptb.command(crate::tx::Command::MakeMoveVec(
            Some(TypeTag::Vector(Box::new(TypeTag::U8))),
            chunks,
        ));
        let ext = ptb.pure(&a.ext);
        let clock = ptb.input(clock());
        ptb.move_call(
            self.package_id,
            "gateway",
            "announce",
            vec![],
            vec![
                cap,
                blob,
                quilt_seq,
                prev,
                dir_buckets,
                meta_version,
                first,
                last,
                count,
                filter_type,
                filter,
                ext,
                clock,
            ],
        );
        Ok(ptb)
    }

    /// Localnet only: mints a certified Blob with the mock Walrus package's
    /// `blob::new_certified` and gives it to this key. Real Walrus has no
    /// such function. Returns the Blob's object ID.
    pub async fn mint_mock_blob(
        &self,
        walrus_package: &Address,
        blob_id: &BlobId,
        size: u64,
        end_epoch: u32,
    ) -> Result<Address, Error> {
        let mut ptb = Ptb::default();
        let id = ptb.pure(blob_id);
        let size = ptb.pure(&size);
        let end = ptb.pure(&end_epoch);
        let blob = ptb.move_call(
            *walrus_package,
            "blob",
            "new_certified",
            vec![],
            vec![id, size, end],
        );
        let me = ptb.pure(&self.address());
        ptb.command(crate::tx::Command::TransferObjects(vec![blob], me));
        let out = self.execute(ptb).await?;
        let b = out
            .changed
            .iter()
            .find(|c| c.created && c.type_repr.ends_with("::blob::Blob"))
            .ok_or_else(|| Error::Tx(format!("{}: no Blob created", out.digest)))?;
        Ok(b.reference.id)
    }

    /// Destroys an expired quilt's Blob object for its storage rebate
    /// (spec 7.3). `walrus_package` is Walrus's current package.
    pub async fn burn_blob(
        &self,
        walrus_package: &Address,
        blob_object_id: &Address,
    ) -> Result<String, Error> {
        let blob = self.owned_ref(blob_object_id).await?;
        let mut ptb = Ptb::default();
        let b = ptb.input(CallArg::ImmOrOwned(blob));
        ptb.move_call(*walrus_package, "blob", "burn", vec![], vec![b]);
        Ok(self.execute(ptb).await?.digest)
    }

    /// Announces a quilt and returns the transaction digest.
    pub async fn announce(
        &self,
        cap_id: &Address,
        blob_object_id: &Address,
        a: &Announce,
    ) -> Result<String, Error> {
        let ptb = self.announce_ptb(cap_id, blob_object_id, a).await?;
        Ok(self.execute(ptb).await?.digest)
    }
}

/// The two `QuiltSealed` fields only the chain knows (spec 5.8, 6.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SealedEvent {
    pub package_version: Option<u64>,
    pub announced_at_ms: Option<u64>,
}

/// Finds the `QuiltSealed` event among a transaction's events: the type
/// from `original_package`, never a look-alike from another package. A
/// package from before v0.5 emits one without the two fields; they come
/// back `None`.
pub fn quilt_sealed(events: &[Event], original_package: &Address) -> Option<SealedEvent> {
    let e = events.iter().find(|e| {
        crate::objects::is_type(&e.type_repr, original_package, "gateway::QuiltSealed")
    })?;
    // u64 fields render as JSON strings.
    let u = |k: &str| match &e.json[k] {
        serde_json::Value::String(s) => s.parse().ok(),
        v => v.as_u64(),
    };
    Some(SealedEvent {
        package_version: u("package_version"),
        announced_at_ms: u("announced_at_ms"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graphql::Event;

    #[test]
    fn quilt_sealed_needs_our_package() {
        let ours = voidwire_msg_protocol::encoding::parse_address(
            "0xbdba43264c66da6a6d99d3f13ec681976baa991b4f3b08dd81808ee45af82602",
        )
        .unwrap();
        let json =
            serde_json::json!({ "package_version": "1", "announced_at_ms": "1797634900665" });
        let fake = Event { type_repr: "0x00000000000000000000000000000000000000000000000000000000000000ee::gateway::QuiltSealed".into(), json: json.clone() };
        let real = Event {
            type_repr: format!("{}::gateway::QuiltSealed", hex0x(&ours)),
            json,
        };
        assert_eq!(quilt_sealed(std::slice::from_ref(&fake), &ours), None);
        assert_eq!(
            quilt_sealed(&[fake, real], &ours),
            Some(SealedEvent {
                package_version: Some(1),
                announced_at_ms: Some(1_797_634_900_665)
            })
        );
    }
}
