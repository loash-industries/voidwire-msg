//! Checks this crate against the example quilt built by examples/generate.ts
//! with the TypeScript reference code. Every patch must decode, re-encode to
//! the same bytes, and carry valid signatures, chunk digests, thread entries,
//! filter bits and column plan.

use std::collections::BTreeMap;
use std::path::PathBuf;
use voidwire_msg_protocol::auth::delegation_text;
use voidwire_msg_protocol::bcs::Bcs;
use voidwire_msg_protocol::encoding::{from_hex, parse_address};
use voidwire_msg_protocol::hash::*;
use voidwire_msg_protocol::names::*;
use voidwire_msg_protocol::planner::{pack_and_plan, pack_record_len, plan, slots, Grid};
use voidwire_msg_protocol::record::{self, Body};
use voidwire_msg_protocol::*;

const GATEWAY: &str = "0xb36d744b654991de7dc6aa629ca65d8669033090f1dbd1224e855a55726980ba";
const OPS: &str = "0xf44bec886f3a514ad87f59900a7f58c1027fe4a473fb1fc85072af44bbc9f32a";
const DM: &str = "0xe61ef8cf4d808ff61b05cf5ca829bc5b5e68c83b372990d79bcac2cab5c5884d";
const OU_LOASH: &str = "0x7dbb47e9bdddeb7818eccf5191827f3659d98cffefa4de1c3b9127fef116abf6";
const ALICE: &str = "0xea5747dfb683050db20edd4195b8ff1700659b2095598052dfce306b1d642b9b";
const BOB: &str = "0x2c54171aed9f9eccc791fbeef4f2387a5ea855bd2553a8f79c654fc4bcbe5189";
const CAROL: &str = "0xd76387864e05e78dd9cab5aa47e44d0f0d9648edf8696fbdfbdf884ab81344e1";

fn patches() -> BTreeMap<String, Vec<u8>> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../examples/out/quilt-42");
    std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("reading {}: {e}", dir.display()))
        .map(|e| {
            let p = e.unwrap().path();
            let name = p
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .strip_suffix(".bin")
                .unwrap()
                .to_string();
            (name, std::fs::read(&p).unwrap())
        })
        .collect()
}

fn addr(s: &str) -> Address {
    parse_address(s).unwrap()
}

fn ed25519_ok(pk: &[u8], msg: &[u8], sig: &[u8]) -> bool {
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, pk)
        .verify(msg, sig)
        .is_ok()
}

/// A Sui Ed25519 personal-message signature: flag 0 ‖ sig ‖ pk, by `signer`.
fn sui_personal_ok(signer: &Address, msg: &[u8], sig: &[u8]) -> bool {
    sig.len() == 97
        && sig[0] == 0
        && sui_address(0, &sig[65..]) == *signer
        && ed25519_ok(&sig[65..], &personal_message_digest(msg), &sig[1..65])
}

/// Every message record in the quilt, from its packs, with its slot.
fn messages(all: &BTreeMap<String, Vec<u8>>) -> Vec<(Slot, StoredMessage, Vec<u8>)> {
    let mut out = Vec::new();
    for pack in 0u16.. {
        let Some(bytes) = all.get(&pack_name(pack)) else {
            break;
        };
        let Body::Pack(p) = record::decode_record(bytes).unwrap() else {
            panic!("p{pack} isn't a pack")
        };
        for (index, m) in p.messages.into_iter().enumerate() {
            let Body::Message(stored) = record::decode_record(&m).unwrap() else {
                panic!("p{pack}[{index}] isn't a message")
            };
            out.push((
                Slot {
                    pack,
                    index: index as u16,
                },
                stored,
                m,
            ));
        }
    }
    out
}

#[test]
fn every_patch_roundtrips() {
    let all = patches();
    assert_eq!(all.len(), 5);
    for (name, bytes) in &all {
        let reencoded = match record::decode_record(bytes).unwrap() {
            Body::Pack(p) => {
                for m in &p.messages {
                    let Body::Message(stored) = record::decode_record(m).unwrap() else {
                        panic!("{name}: not a message")
                    };
                    assert_eq!(
                        &record::message_record(&stored),
                        m,
                        "{name}: a message re-encodes differently"
                    );
                }
                assert_eq!(
                    pack_record_len(
                        &p.messages
                            .iter()
                            .map(|m| m.len() as u64)
                            .collect::<Vec<_>>()
                    ),
                    bytes.len() as u64
                );
                record::pack_record(&p)
            }
            Body::Chunk(c) => record::chunk_record(&c),
            Body::Meta(m) => record::meta_record(&m),
            Body::Dir(d) => record::dir_record(&d),
            other => panic!("{name}: unexpected {other:?}"),
        };
        assert_eq!(&reencoded, bytes, "{name} re-encodes differently");
    }
}

#[test]
fn messages_verify() {
    let all = patches();
    let gateway = addr(GATEWAY);
    let mut seen = 0;
    for (slot, stored, _) in messages(&all) {
        let name = format!("p{}[{}]", slot.pack, slot.index);
        seen += 1;
        assert_eq!(stored.gateway, gateway);
        let env = EnvelopeBytes::decode(stored.envelope.clone()).unwrap();
        let e = &env.envelope;
        assert_eq!(e.gateway, gateway, "envelope names the gateway");
        assert_eq!(e.auth.kind, "session");

        // Session auth: the wallet signed the delegation text, the session key signed the envelope.
        let sa = SessionAuth::from_bcs(&e.auth.data).unwrap();
        let d = Delegation::from_bcs(&sa.delegation).unwrap();
        assert_eq!(d.sender, e.sender);
        assert!(
            sui_personal_ok(
                &d.sender,
                delegation_text(&d).as_bytes(),
                &d.wallet_signature
            ),
            "{name}: delegation"
        );
        assert!(
            ed25519_ok(&d.session_public_key, &env.signing_digest(), &sa.signature),
            "{name}: envelope signature"
        );
        assert!(e.created_at_ms < d.expires_at_ms);

        // Chunk digests listed in the signed envelope match the chunk patches.
        for (i, c) in e.chunks.iter().enumerate() {
            let chunk = &all[&chunk_patch_name(&e.msg_id, i as u16)];
            assert_eq!(chunk.len() as u32, c.size);
            assert_eq!(chunk_digest(chunk), c.digest);
            let Body::Chunk(ac) = record::decode_record(chunk).unwrap() else {
                panic!()
            };
            assert_eq!((ac.msg_id, ac.index), (e.msg_id, i as u16));
        }
    }
    assert_eq!(seen, 6);
}

#[test]
fn meta_entries_filter_and_plan() {
    let all = patches();
    let Body::Meta(meta) = record::decode_record(&all[META_PATCH]).unwrap() else {
        panic!()
    };
    assert_eq!(meta.link.gateway, addr(GATEWAY));
    assert_eq!(meta.link.quilt_seq, 42);
    assert_eq!(meta.link.message_count, 6);

    // Each entry lists its thread's messages contiguously in seq order
    // (spec 5.5), and each slot points at that message in its pack (5.6).
    let msgs = messages(&all);
    let mut positions = BTreeMap::new();
    for (slot, m, _) in &msgs {
        let env = EnvelopeBytes::decode(m.envelope.clone()).unwrap().envelope;
        positions.insert(env.msg_id, (env.thread_id, m.term, m.seq, *slot));
    }
    for entry in &meta.link.threads {
        assert_eq!(
            entry.last_seq - entry.first_seq + 1,
            entry.msg_ids.len() as u64
        );
        assert_eq!(entry.slots.len(), entry.msg_ids.len());
        for (i, id) in entry.msg_ids.iter().enumerate() {
            assert_eq!(
                positions[id],
                (
                    entry.thread_id,
                    entry.term,
                    entry.first_seq + i as u64,
                    entry.slots[i]
                )
            );
        }
    }

    // The filter: each thread, every member of both (9 or fewer), and ops's OU scope.
    let tags = [
        thread_tag(&addr(OPS)),
        thread_tag(&addr(DM)),
        address_tag(&addr(ALICE)),
        address_tag(&addr(BOB)),
        address_tag(&addr(CAROL)),
        ou_tag(&addr(OU_LOASH)),
    ];
    assert_eq!(meta.filter.kind, "bloom");
    let filter = BloomFilter::from_bcs(&meta.filter.data).unwrap();
    let rebuilt = bloom::build(tags, filter.salt, bloom::DEFAULT_K);
    assert_eq!(rebuilt, filter, "Bloom bits match the TypeScript reference");
    assert!(tags.iter().all(|t| bloom::contains(&filter, t)));
    assert_eq!(filter.bits, from_hex("6fbc0c7d4bc58ae27be614b037").unwrap());

    // Column plan, as recorded in quilt-example.json.
    let sizes: Vec<(&str, u64)> = all
        .iter()
        .map(|(n, b)| (n.as_str(), b.len() as u64))
        .collect();
    let p = plan(&Grid::WALRUS_1000, &sizes).unwrap();
    assert_eq!(
        (p.symbol_size, p.index_cols, p.columns_used, p.units),
        (2, 1, 19, 63)
    );

    // Packing the messages again, in accept order, gives the same packs
    // and plan as the TypeScript reference.
    let mut accept_order: Vec<&(Slot, StoredMessage, Vec<u8>)> = msgs.iter().collect();
    accept_order.sort_by_key(|(slot, _, _)| (slot.pack, slot.index));
    let records: Vec<&[u8]> = accept_order.iter().map(|(_, _, r)| r.as_slice()).collect();
    let lens: Vec<u64> = records.iter().map(|r| r.len() as u64).collect();
    let others: Vec<(&str, u64)> = all
        .iter()
        .filter(|(n, _)| !n.starts_with('p'))
        .map(|(n, b)| (n.as_str(), b.len() as u64))
        .collect();
    let (packs, p2) = pack_and_plan(&Grid::WALRUS_1000, &lens, &others).unwrap();
    assert_eq!(p2, p);
    assert_eq!(
        slots(&packs),
        accept_order.iter().map(|(s, _, _)| *s).collect::<Vec<_>>()
    );
    for (i, r) in packs.iter().enumerate() {
        let bytes = record::pack_record(&MessagePack {
            messages: records[r.clone()].iter().map(|m| m.to_vec()).collect(),
        });
        assert_eq!(
            bytes,
            all[&pack_name(i as u16)],
            "p{i} matches the reference byte for byte"
        );
    }
}

#[test]
fn directory_bucket() {
    let all = patches();
    let Body::Dir(d) = record::decode_record(&all[&dir_patch_name(0)]).unwrap() else {
        panic!()
    };
    assert_eq!(
        (d.link.bucket, d.link.bucket_count, d.link.as_of_quilt_seq),
        (0, 1, 41)
    );
    assert_eq!(bucket_of(&addr(OPS), 1), 0);
}
