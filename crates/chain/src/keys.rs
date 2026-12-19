//! Ed25519 Sui keys with ring. Production keys belong in a KMS (spec 7.4);
//! this is the file and environment signer for development.

use crate::Error;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{Ed25519KeyPair, KeyPair};
use voidwire_msg_protocol::encoding::{b64std, bech32, from_b64std, from_bech32, from_hex};
use voidwire_msg_protocol::hash::{
    personal_message_digest, sui_address, transaction_signing_digest,
};
use voidwire_msg_protocol::Address;

pub const FLAG_ED25519: u8 = 0;

/// Anything that signs Sui transactions for the gateway. Swap in a KMS
/// implementation for production.
pub trait Signer: Send + Sync {
    fn address(&self) -> Address;
    /// A Sui serialized signature over the transaction's intent digest.
    fn sign_transaction(&self, tx_data_bcs: &[u8]) -> Vec<u8>;
}

pub struct Ed25519Signer {
    key: Ed25519KeyPair,
    seed: [u8; 32],
}

impl Ed25519Signer {
    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self {
            key: Ed25519KeyPair::from_seed_unchecked(&seed).expect("32-byte seed"),
            seed,
        }
    }

    pub fn generate() -> Self {
        let mut seed = [0u8; 32];
        SystemRandom::new()
            .fill(&mut seed)
            .expect("system randomness");
        Self::from_seed(seed)
    }

    /// Parses `suiprivkey1...` (bech32, as `sui keytool export` prints),
    /// base64 of flag ‖ seed (the Sui keystore form), or 32 hex bytes.
    pub fn parse(s: &str) -> Result<Self, Error> {
        let s = s.trim();
        let bytes = if s.starts_with("suiprivkey") {
            let (hrp, data) = from_bech32(s).map_err(|e| Error::Key(e.to_string()))?;
            if hrp != "suiprivkey" {
                return Err(Error::Key("wrong bech32 prefix".into()));
            }
            data
        } else if let Ok(h) = from_hex(s) {
            let mut v = vec![FLAG_ED25519];
            v.extend(h);
            v
        } else {
            from_b64std(s).map_err(|e| Error::Key(e.to_string()))?
        };
        match bytes.split_first() {
            Some((&FLAG_ED25519, seed)) if seed.len() == 32 => {
                Ok(Self::from_seed(seed.try_into().unwrap()))
            }
            Some((&flag, _)) if flag != FLAG_ED25519 => Err(Error::Key(format!(
                "only Ed25519 keys are supported, got scheme flag {flag}"
            ))),
            _ => Err(Error::Key("expected a 32-byte Ed25519 key".into())),
        }
    }

    pub fn to_suiprivkey(&self) -> String {
        let mut data = vec![FLAG_ED25519];
        data.extend_from_slice(&self.seed);
        bech32("suiprivkey", &data)
    }

    pub fn public_key(&self) -> [u8; 32] {
        self.key.public_key().as_ref().try_into().unwrap()
    }

    /// Flag 0 ‖ signature ‖ public key.
    fn serialized(&self, digest: &[u8]) -> Vec<u8> {
        let mut v = Vec::with_capacity(97);
        v.push(FLAG_ED25519);
        v.extend_from_slice(self.key.sign(digest).as_ref());
        v.extend_from_slice(&self.public_key());
        v
    }

    /// A raw Ed25519 signature, as a session key signs envelope digests.
    pub fn sign_raw(&self, msg: &[u8]) -> Vec<u8> {
        self.key.sign(msg).as_ref().to_vec()
    }

    pub fn sign_personal_message(&self, msg: &[u8]) -> Vec<u8> {
        self.serialized(&personal_message_digest(msg))
    }
}

impl Signer for Ed25519Signer {
    fn address(&self) -> Address {
        sui_address(FLAG_ED25519, &self.public_key())
    }
    fn sign_transaction(&self, tx_data_bcs: &[u8]) -> Vec<u8> {
        self.serialized(&transaction_signing_digest(tx_data_bcs))
    }
}

pub fn signature_b64(sig: &[u8]) -> String {
    b64std(sig)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_formats_roundtrip() {
        let k = Ed25519Signer::from_seed([9; 32]);
        let k2 = Ed25519Signer::parse(&k.to_suiprivkey()).unwrap();
        assert_eq!(k.address(), k2.address());
        let k3 = Ed25519Signer::parse(&b64std(&[&[0u8][..], &[9; 32]].concat())).unwrap();
        assert_eq!(k.address(), k3.address());
        assert!(
            Ed25519Signer::parse(&bech32("suiprivkey", &[&[1u8][..], &[9; 32]].concat())).is_err()
        );
    }
}
