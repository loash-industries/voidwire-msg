//! Signature checks. Ed25519 is verified locally with ring. Other Sui schemes
//! (multisig, passkey, secp256k1/r1) go to the full node's `verifySignature`,
//! so the gateway doesn't need fastcrypto; callers should cache those results
//! per delegation. zkLogin (spec 5.2, ADR 0002), alone or inside a multisig,
//! is checked by the node as of the current epoch: a zkLogin signature that
//! passes now may fail in a later epoch, so callers cache it for one epoch
//! at most (see [`holds_zklogin`]).

use crate::graphql::Sui;
use crate::Error;
use voidwire_msg_protocol::hash::{personal_message_digest, sui_address};
use voidwire_msg_protocol::Address;

/// Sui signature scheme flags and their registry names (spec 5.2). Flag 4
/// was BLS12-381 and isn't a wallet scheme.
pub const WALLET_SCHEMES: &[(u8, &str)] = &[
    (0, "ed25519"),
    (1, "secp256k1"),
    (2, "secp256r1"),
    (3, "multisig"),
    (5, "zklogin"),
    (6, "passkey"),
];

/// The zkLogin flag.
pub const ZKLOGIN: u8 = 5;

/// Whether a Sui serialized signature is zkLogin, or a multisig holding a
/// zkLogin signature or key. Such a signature's validity depends on the
/// epoch and the provider keys Sui holds, so it can change at an epoch's end.
/// A malformed multisig counts as not holding one.
pub fn holds_zklogin(sig: &[u8]) -> bool {
    match sig.first() {
        Some(&ZKLOGIN) => true,
        Some(3) => multisig_members(&sig[1..]).is_ok_and(|zk| zk),
        _ => false,
    }
}

pub fn scheme_name(flag: u8) -> Option<&'static str> {
    WALLET_SCHEMES
        .iter()
        .find(|(f, _)| *f == flag)
        .map(|(_, n)| *n)
}

pub fn ed25519(public_key: &[u8], msg: &[u8], sig: &[u8]) -> bool {
    public_key.len() == 32
        && sig.len() == 64
        && ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
            .verify(msg, sig)
            .is_ok()
}

/// Checks a Sui serialized signature over a personal message, by `signer`.
/// Without a `Sui` client only Ed25519 signatures can be checked, and others
/// return an error.
pub async fn personal_message(
    sui: Option<&Sui>,
    signer: &Address,
    msg: &[u8],
    sig: &[u8],
) -> Result<bool, Error> {
    match sig.first() {
        Some(0) if sig.len() == 97 => {
            let pk = &sig[65..];
            Ok(sui_address(0, pk) == *signer
                && ed25519(pk, &personal_message_digest(msg), &sig[1..65]))
        }
        Some(0) | None => Ok(false),
        Some(&f) if scheme_name(f).is_none() => Err(Error::Unsupported(format!(
            "wallet signature scheme flag {f}"
        ))),
        Some(3) => {
            match multisig_members(&sig[1..]) {
                Ok(_) => {}
                // Malformed: not a valid signature.
                Err(Error::Decode(_)) => return Ok(false),
                Err(e) => return Err(e),
            }
            match sui {
                Some(sui) => sui.verify_personal_message(msg, sig, signer).await,
                None => Err(Error::Unsupported(
                    "only Ed25519 wallet signatures can be verified offline".into(),
                )),
            }
        }
        Some(_) => match sui {
            Some(sui) => sui.verify_personal_message(msg, sig, signer).await,
            None => Err(Error::Unsupported(
                "only Ed25519 wallet signatures can be verified offline".into(),
            )),
        },
    }
}

/// Refuses a multisig with any signature or public key of a scheme v1
/// doesn't accept, and says whether it holds a zkLogin signature or key.
/// Layout as in sui-types:
/// `MultiSig { sigs: vector<CompressedSignature>, bitmap: u16,
/// multisig_pk: { pk_map: vector<(PublicKey, u8)>, threshold: u16 } }`.
/// Enum variants: 0 Ed25519, 1 Secp256k1, 2 Secp256r1, 3 ZkLogin, 4 Passkey,
/// and later ones (MLDSA65, Secp384r1) this gateway doesn't take. A zkLogin
/// signature is its authenticator's bytes and a zkLogin key its public
/// identifier, each a length-prefixed vector.
fn multisig_members(body: &[u8]) -> Result<bool, Error> {
    use voidwire_msg_protocol::bcs::Reader;
    let bad = |e: voidwire_msg_protocol::bcs::Error| Error::Decode(format!("multisig: {e}"));
    let refuse = |what: &str, v: u64| {
        Err(Error::Unsupported(format!(
            "multisig {what} of scheme variant {v}"
        )))
    };
    let mut zklogin = false;
    let mut r = Reader::new(body);
    let n = r.len(1).map_err(bad)?;
    for _ in 0..n {
        match r.uleb().map_err(bad)? {
            0..=2 => {
                r.take(64).map_err(bad)?;
            }
            v @ (3 | 4) => {
                zklogin |= v == 3;
                let l = r.len(1).map_err(bad)?;
                r.take(l).map_err(bad)?;
            }
            v => return refuse("signature", v),
        }
    }
    r.take(2).map_err(bad)?;
    let n = r.len(1).map_err(bad)?;
    for _ in 0..n {
        match r.uleb().map_err(bad)? {
            0 => r.take(32).map_err(bad)?,
            1 | 2 | 4 => r.take(33).map_err(bad)?,
            3 => {
                zklogin = true;
                let l = r.len(1).map_err(bad)?;
                r.take(l).map_err(bad)?
            }
            v => return refuse("public key", v),
        };
        r.take(1).map_err(bad)?;
    }
    r.take(2).map_err(bad)?;
    if r.remaining() != 0 {
        return Err(Error::Decode("multisig: trailing bytes".into()));
    }
    Ok(zklogin)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 1-of-2 multisig (Ed25519 + Secp256k1 keys, the Ed25519 key signed
    /// "quilt"), serialized by @mysten/sui 3.2.0, flag byte included.
    const MULTISIG_TS: &str = "030100c2b85c7e4e484634c97f5ee7513e7b893855483ba5412b6aa0a01e1eaa91e800c680ecb15f29477fcddf05870a498a69fd883b9444f27cdb2d0ef042a53c940a010002008a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c0101024d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766010100";

    #[test]
    fn multisig_member_schemes() {
        let ts = voidwire_msg_protocol::encoding::from_hex(MULTISIG_TS).unwrap();
        assert_eq!(ts[0], 3);
        assert!(!multisig_members(&ts[1..]).unwrap());
        assert!(!holds_zklogin(&ts));

        // sigs: [Ed25519(64)], bitmap, pk_map: [(Ed25519(32), 1), (Secp256k1(33), 1)], threshold
        let mut ok = vec![1u8, 0];
        ok.extend([7; 64]);
        ok.extend([1, 0]);
        ok.extend([2, 0]);
        ok.extend([9; 32]);
        ok.push(1);
        ok.push(1);
        ok.extend([9; 33]);
        ok.push(1);
        ok.extend([1, 0]);
        assert!(!multisig_members(&ok).unwrap());

        // The second key is zkLogin: accepted, and marked as holding zkLogin
        // even though only the Ed25519 key signed.
        let mut zk = vec![1u8, 0];
        zk.extend([7; 64]);
        zk.extend([1, 0]);
        zk.extend([2, 0]);
        zk.extend([9; 32]);
        zk.push(1);
        zk.extend([3, 3, 1, 2, 3]);
        zk.push(1);
        zk.extend([1, 0]);
        assert!(multisig_members(&zk).unwrap());
        assert!(holds_zklogin(&[vec![3], zk].concat()));

        // A zkLogin signature and its key.
        let zs = [
            vec![1u8, 3, 2, 5, 5],
            vec![1, 0],
            vec![1, 3, 1, 9, 1],
            vec![1, 0],
        ]
        .concat();
        assert!(multisig_members(&zs).unwrap());

        // A key of a scheme this gateway doesn't take (variant 5, MLDSA65).
        let other = [vec![0u8], vec![0, 0], vec![1, 5]].concat();
        assert!(matches!(
            multisig_members(&other),
            Err(Error::Unsupported(_))
        ));

        // A zkLogin key whose length runs past the end.
        let short = [vec![0u8], vec![0, 0], vec![1, 3, 9, 1]].concat();
        assert!(matches!(multisig_members(&short), Err(Error::Decode(_))));
    }

    #[tokio::test]
    async fn zklogin_needs_the_node() {
        let sig = [5u8; 200];
        assert!(holds_zklogin(&sig));
        assert_eq!(scheme_name(ZKLOGIN), Some("zklogin"));
        // Offline, only Ed25519 can be checked.
        assert!(matches!(
            personal_message(None, &[0; 32], b"m", &sig).await,
            Err(Error::Unsupported(_))
        ));
    }
}
