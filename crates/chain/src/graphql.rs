//! A Sui client over the public GraphQL API. Public fullnodes have dropped
//! JSON-RPC; GraphQL needs only HTTPS and JSON, where gRPC would pull in
//! tonic, prost and the Sui SDK crates.

use crate::http::Http;
use crate::tx::ObjectRef;
use crate::Error;
use serde_json::{json, Value};
use std::time::Duration;
use voidwire_msg_protocol::encoding::{
    b64std, digest_from_base58, from_b64std, hex0x, parse_address,
};
use voidwire_msg_protocol::Address;

pub const TESTNET_GRAPHQL: &str = "https://graphql.testnet.sui.io/graphql";
/// `Coin<SUI>`.
pub const SUI_COIN: &str = "0x2::coin::Coin<0x2::sui::SUI>";

#[derive(Clone)]
pub struct Sui {
    http: Http,
    url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Owner {
    Address(Address),
    Object(Address),
    Shared { initial_shared_version: u64 },
    Immutable,
    Other(String),
}

/// An object read by field name: `Sui::object_json`.
#[derive(Debug, Clone)]
pub struct JsonObject {
    pub version: u64,
    pub type_repr: String,
    pub json: Value,
}

#[derive(Debug, Clone)]
pub struct Object {
    pub reference: ObjectRef,
    pub owner: Owner,
    pub type_repr: String,
    /// BCS of the Move struct.
    pub contents: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct Coin {
    pub reference: ObjectRef,
    pub balance: u64,
}

#[derive(Debug, Clone)]
pub struct Executed {
    pub digest: String,
    pub success: bool,
    pub error: Option<String>,
    /// Objects the transaction created or mutated, with their new refs.
    pub changed: Vec<Changed>,
    pub events: Vec<Event>,
}

/// An emitted Move event, as the node renders it to JSON. Fields are read
/// by name, so a reader doesn't depend on the event's BCS layout.
#[derive(Debug, Clone)]
pub struct Event {
    pub type_repr: String,
    pub json: Value,
}

const EVENT_FIELDS: &str = "events(first: 50) { nodes { contents { type { repr } json } } }";

fn parse_events(effects: &Value) -> Vec<Event> {
    effects["events"]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|n| Event {
            type_repr: str_field(n, &["contents", "type", "repr"])
                .unwrap_or_default()
                .to_string(),
            json: n["contents"]["json"].clone(),
        })
        .collect()
}

#[derive(Debug, Clone)]
pub struct Changed {
    pub reference: ObjectRef,
    pub owner: Owner,
    pub type_repr: String,
    pub created: bool,
}

const OBJECT_FIELDS: &str = "address version digest \
    owner { __typename ... on AddressOwner { address { address } } ... on ObjectOwner { address { address } } ... on Shared { initialSharedVersion } } \
    asMoveObject { contents { type { repr } bcs } }";

fn str_field<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter().try_fold(v, |v, k| v.get(k))?.as_str()
}

fn parse_owner(v: &Value) -> Owner {
    match v.get("__typename").and_then(Value::as_str) {
        Some("AddressOwner") => str_field(v, &["address", "address"])
            .and_then(|a| parse_address(a).ok())
            .map(Owner::Address)
            .unwrap_or(Owner::Other("AddressOwner".into())),
        Some("ObjectOwner") => str_field(v, &["address", "address"])
            .and_then(|a| parse_address(a).ok())
            .map(Owner::Object)
            .unwrap_or(Owner::Other("ObjectOwner".into())),
        Some("Shared") => Owner::Shared {
            initial_shared_version: v
                .get("initialSharedVersion")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        },
        Some("Immutable") => Owner::Immutable,
        other => Owner::Other(other.unwrap_or("unknown").to_string()),
    }
}

fn parse_ref(v: &Value) -> Result<ObjectRef, Error> {
    let bad = |m: &str| Error::Decode(format!("object ref: {m}"));
    Ok(ObjectRef {
        id: parse_address(
            v.get("address")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("address"))?,
        )
        .map_err(|e| bad(&e.to_string()))?,
        version: v
            .get("version")
            .and_then(Value::as_u64)
            .ok_or_else(|| bad("version"))?,
        digest: digest_from_base58(
            v.get("digest")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("digest"))?,
        )
        .map_err(|e| bad(&e.to_string()))?,
    })
}

fn parse_object(v: &Value) -> Result<Object, Error> {
    Ok(Object {
        reference: parse_ref(v)?,
        owner: v
            .get("owner")
            .map(parse_owner)
            .unwrap_or(Owner::Other("none".into())),
        type_repr: str_field(v, &["asMoveObject", "contents", "type", "repr"])
            .unwrap_or_default()
            .to_string(),
        contents: match str_field(v, &["asMoveObject", "contents", "bcs"]) {
            Some(b) => from_b64std(b).map_err(|e| Error::Decode(format!("object bcs: {e}")))?,
            None => Vec::new(),
        },
    })
}

impl Sui {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            http: Http::new(Duration::from_secs(30)),
            url: url.into(),
        }
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub async fn query(&self, query: &str, variables: Value) -> Result<Value, Error> {
        let resp = self
            .http
            .post_json(
                &self.url,
                &json!({ "query": query, "variables": variables }),
            )
            .await?;
        if let Some(errs) = resp
            .get("errors")
            .and_then(Value::as_array)
            .filter(|e| !e.is_empty())
        {
            let msg: Vec<&str> = errs
                .iter()
                .filter_map(|e| e.get("message").and_then(Value::as_str))
                .collect();
            return Err(Error::GraphQl(msg.join("; ")));
        }
        resp.get("data")
            .cloned()
            .ok_or_else(|| Error::GraphQl("response has no data".into()))
    }

    pub async fn chain_identifier(&self) -> Result<String, Error> {
        let d = self.query("{ chainIdentifier }", json!({})).await?;
        Ok(d["chainIdentifier"]
            .as_str()
            .unwrap_or_default()
            .to_string())
    }

    /// The current epoch's reference gas price, in MIST.
    pub async fn reference_gas_price(&self) -> Result<u64, Error> {
        let d = self
            .query("{ epoch { referenceGasPrice } }", json!({}))
            .await?;
        d["epoch"]["referenceGasPrice"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| Error::Decode("referenceGasPrice".into()))
    }

    /// The current Walrus/Sui epoch number, as GraphQL sees it.
    pub async fn epoch(&self) -> Result<u64, Error> {
        let d = self.query("{ epoch { epochId } }", json!({})).await?;
        d["epoch"]["epochId"]
            .as_u64()
            .ok_or_else(|| Error::Decode("epochId".into()))
    }

    pub async fn object(&self, id: &Address) -> Result<Option<Object>, Error> {
        let q = format!("query($a: SuiAddress!) {{ object(address: $a) {{ {OBJECT_FIELDS} }} }}");
        let d = self.query(&q, json!({ "a": hex0x(id) })).await?;
        match d.get("object") {
            Some(Value::Null) | None => Ok(None),
            Some(o) => Ok(Some(parse_object(o)?)),
        }
    }

    /// An object's type, version and contents as JSON, or `None` if there's
    /// no object with that ID. For another package's objects, whose layout
    /// can change with its versions (Armature's `OU`), read by field name.
    pub async fn object_json(&self, id: &Address) -> Result<Option<JsonObject>, Error> {
        let q = "query($a: SuiAddress!) { object(address: $a) { version asMoveObject { contents { type { repr } json } } } }";
        let d = self.query(q, json!({ "a": hex0x(id) })).await?;
        let o = &d["object"];
        if o.is_null() {
            return Ok(None);
        }
        let version = o["version"]
            .as_u64()
            .ok_or_else(|| Error::Decode(format!("object {}: version", hex0x(id))))?;
        let c = &o["asMoveObject"]["contents"];
        Ok(Some(JsonObject {
            version,
            type_repr: str_field(c, &["type", "repr"])
                .unwrap_or_default()
                .to_string(),
            json: c["json"].clone(),
        }))
    }

    /// A dynamic field's value as JSON, or `None` if the field isn't there.
    pub async fn dynamic_field_json(
        &self,
        parent: &Address,
        name_type: &str,
        name_bcs: &[u8],
    ) -> Result<Option<Value>, Error> {
        let q = "query($p: SuiAddress!, $t: String!, $b: Base64!) { address(address: $p) { dynamicField(name: { type: $t, bcs: $b }) { \
                 value { __typename ... on MoveValue { json } ... on MoveObject { contents { json } } } } } }";
        let d = self
            .query(
                q,
                json!({ "p": hex0x(parent), "t": name_type, "b": b64std(name_bcs) }),
            )
            .await?;
        let v = &d["address"]["dynamicField"]["value"];
        if v.is_null() {
            return Ok(None);
        }
        Ok(Some(if v.get("json").is_some() {
            v["json"].clone()
        } else {
            v["contents"]["json"].clone()
        }))
    }

    /// Coins of `coin_type` owned by `owner`, largest first.
    pub async fn coins(&self, owner: &Address, coin_type: &str) -> Result<Vec<Coin>, Error> {
        let q = "query($o: SuiAddress!, $t: String!) { address(address: $o) { objects(first: 50, filter: { type: $t }) { nodes { address version digest contents { bcs } } } } }";
        let d = self
            .query(q, json!({ "o": hex0x(owner), "t": coin_type }))
            .await?;
        let mut coins = Vec::new();
        for n in d["address"]["objects"]["nodes"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let bcs = from_b64std(str_field(n, &["contents", "bcs"]).unwrap_or_default())
                .map_err(|e| Error::Decode(e.to_string()))?;
            let balance = crate::objects::coin_balance(&bcs)
                .map_err(|e| Error::Decode(format!("coin: {e}")))?;
            coins.push(Coin {
                reference: parse_ref(n)?,
                balance,
            });
        }
        coins.sort_by(|a, b| b.balance.cmp(&a.balance));
        Ok(coins)
    }

    /// One page of objects of type `type_repr` owned by `owner`: refs and
    /// contents, and the cursor for the next page if there is one.
    pub async fn owned_objects(
        &self,
        owner: &Address,
        type_repr: &str,
        after: Option<&str>,
    ) -> Result<(Vec<(ObjectRef, Vec<u8>)>, Option<String>), Error> {
        let q = "query($o: SuiAddress!, $t: String!, $c: String) { address(address: $o) { objects(first: 50, after: $c, filter: { type: $t }) { \
                 pageInfo { hasNextPage endCursor } nodes { address version digest contents { bcs } } } } }";
        let d = self
            .query(q, json!({ "o": hex0x(owner), "t": type_repr, "c": after }))
            .await?;
        let objs = &d["address"]["objects"];
        let mut out = Vec::new();
        for n in objs["nodes"].as_array().into_iter().flatten() {
            let bcs = from_b64std(str_field(n, &["contents", "bcs"]).unwrap_or_default())
                .map_err(|e| Error::Decode(e.to_string()))?;
            out.push((parse_ref(n)?, bcs));
        }
        let next = if objs["pageInfo"]["hasNextPage"].as_bool() == Some(true) {
            str_field(objs, &["pageInfo", "endCursor"]).map(String::from)
        } else {
            None
        };
        Ok((out, next))
    }

    /// Total `Coin<SUI>` balance, in MIST.
    pub async fn sui_balance(&self, owner: &Address) -> Result<u64, Error> {
        let d = self
            .query("query($o: SuiAddress!) { address(address: $o) { balance(coinType: \"0x2::sui::SUI\") { totalBalance } } }", json!({ "o": hex0x(owner) }))
            .await?;
        Ok(str_field(&d, &["address", "balance", "totalBalance"])
            .and_then(|s| s.parse().ok())
            .unwrap_or(0))
    }

    /// A dynamic field's value BCS, for example one entry of a `Table`.
    pub async fn dynamic_field(
        &self,
        parent: &Address,
        name_type: &str,
        name_bcs: &[u8],
    ) -> Result<Option<Vec<u8>>, Error> {
        // `address`, not `object`: a Table's UID isn't an object of its own.
        let q = "query($p: SuiAddress!, $t: String!, $b: Base64!) { address(address: $p) { dynamicField(name: { type: $t, bcs: $b }) { \
                 value { __typename ... on MoveValue { bcs } ... on MoveObject { contents { bcs } } } } } }";
        let d = self
            .query(
                q,
                json!({ "p": hex0x(parent), "t": name_type, "b": b64std(name_bcs) }),
            )
            .await?;
        let v = &d["address"]["dynamicField"]["value"];
        let b = v
            .get("bcs")
            .and_then(Value::as_str)
            .or_else(|| str_field(v, &["contents", "bcs"]));
        b.map(|b| from_b64std(b).map_err(|e| Error::Decode(e.to_string())))
            .transpose()
    }

    /// Walrus's current epoch and current package, from its shared `System`
    /// object. The system state is a dynamic field whose layout changes
    /// with Walrus versions, so the epoch is read by name from its JSON.
    pub async fn walrus_state(&self, system: &Address) -> Result<(u32, Address), Error> {
        let q = "query($s: SuiAddress!) { object(address: $s) { asMoveObject { contents { json } } \
                 dynamicFields(first: 10) { nodes { value { ... on MoveValue { type { repr } json } } } } } }";
        let d = self.query(q, json!({ "s": hex0x(system) })).await?;
        let o = &d["object"];
        let bad = |m: &str| Error::Decode(format!("Walrus System {}: {m}", hex0x(system)));
        let pkg = str_field(o, &["asMoveObject", "contents", "json", "package_id"])
            .ok_or_else(|| bad("no package_id"))?;
        let pkg = parse_address(pkg).map_err(|e| bad(&e.to_string()))?;
        let inner = o["dynamicFields"]["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|n| {
                str_field(n, &["value", "type", "repr"])
                    .is_some_and(|r| r.contains("::system_state_inner::SystemStateInner"))
            })
            .ok_or_else(|| bad("no system state"))?;
        let e = &inner["value"]["json"]["committee"]["epoch"];
        let epoch = e
            .as_u64()
            .or_else(|| e.as_str().and_then(|s| s.parse().ok()))
            .ok_or_else(|| bad("no committee.epoch"))?;
        Ok((epoch as u32, pkg))
    }

    /// One page of `parent`'s dynamic fields, as (name BCS, value BCS).
    pub async fn dynamic_fields(
        &self,
        parent: &Address,
        after: Option<&str>,
    ) -> Result<(Vec<(Vec<u8>, Vec<u8>)>, Option<String>), Error> {
        let q = "query($p: SuiAddress!, $c: String) { address(address: $p) { dynamicFields(first: 50, after: $c) { \
                 pageInfo { hasNextPage endCursor } nodes { name { bcs } value { __typename ... on MoveValue { bcs } ... on MoveObject { contents { bcs } } } } } } }";
        let d = self
            .query(q, json!({ "p": hex0x(parent), "c": after }))
            .await?;
        let f = &d["address"]["dynamicFields"];
        let dec = |s: Option<&str>| {
            from_b64std(s.unwrap_or_default()).map_err(|e| Error::Decode(e.to_string()))
        };
        let mut out = Vec::new();
        for n in f["nodes"].as_array().into_iter().flatten() {
            let v = &n["value"];
            out.push((
                dec(str_field(n, &["name", "bcs"]))?,
                dec(v
                    .get("bcs")
                    .and_then(Value::as_str)
                    .or_else(|| str_field(v, &["contents", "bcs"])))?,
            ));
        }
        let next = if f["pageInfo"]["hasNextPage"].as_bool() == Some(true) {
            str_field(f, &["pageInfo", "endCursor"]).map(String::from)
        } else {
            None
        };
        Ok((out, next))
    }

    pub async fn execute(&self, tx_bcs: &[u8], signatures: &[Vec<u8>]) -> Result<Executed, Error> {
        let q = format!(
            "mutation($tx: Base64!, $sigs: [Base64!]!) {{ executeTransaction(transactionDataBcs: $tx, signatures: $sigs) {{ effects {{ \
             digest status executionError {{ message }} \
             objectChanges(first: 50) {{ nodes {{ address idCreated idDeleted outputState {{ {OBJECT_FIELDS} }} }} }} {EVENT_FIELDS} }} }} }}"
        );
        let sigs: Vec<String> = signatures.iter().map(|s| b64std(s)).collect();
        let d = self
            .query(&q, json!({ "tx": b64std(tx_bcs), "sigs": sigs }))
            .await?;
        let e = &d["executeTransaction"]["effects"];
        let mut changed = Vec::new();
        for n in e["objectChanges"]["nodes"].as_array().into_iter().flatten() {
            if n["idDeleted"].as_bool() == Some(true) || n["outputState"].is_null() {
                continue;
            }
            let o = parse_object(&n["outputState"])?;
            changed.push(Changed {
                reference: o.reference,
                owner: o.owner,
                type_repr: o.type_repr,
                created: n["idCreated"].as_bool() == Some(true),
            });
        }
        Ok(Executed {
            digest: e["digest"].as_str().unwrap_or_default().to_string(),
            success: e["status"].as_str() == Some("SUCCESS"),
            error: str_field(e, &["executionError", "message"]).map(str::to_string),
            changed,
            events: parse_events(e),
        })
    }

    /// The events of an executed transaction. `None` if the node doesn't
    /// know the digest (yet).
    pub async fn transaction_events(&self, digest: &str) -> Result<Option<Vec<Event>>, Error> {
        let q = format!(
            "query($d: String!) {{ transaction(digest: $d) {{ effects {{ {EVENT_FIELDS} }} }} }}"
        );
        let d = self.query(&q, json!({ "d": digest })).await?;
        let e = &d["transaction"]["effects"];
        Ok((!e.is_null()).then(|| parse_events(e)))
    }

    /// Dry-runs a transaction and returns its gas cost in MIST
    /// (computation + storage − rebate), or the abort message.
    pub async fn simulate(&self, tx_bcs: &[u8]) -> Result<Result<i64, String>, Error> {
        let q = "query($t: JSON!) { simulateTransaction(transaction: $t) { effects { status executionError { message } \
                 gasEffects { gasSummary { computationCost storageCost storageRebate } } } } }";
        let d = self
            .query(q, json!({ "t": { "bcs": { "value": b64std(tx_bcs) } } }))
            .await?;
        let e = &d["simulateTransaction"]["effects"];
        if e["status"].as_str() != Some("SUCCESS") {
            return Ok(Err(str_field(e, &["executionError", "message"])
                .unwrap_or("simulation failed")
                .to_string()));
        }
        let g = &e["gasEffects"]["gasSummary"];
        let n = |k: &str| {
            g[k].as_str()
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0)
        };
        Ok(Ok(
            n("computationCost") + n("storageCost") - n("storageRebate")
        ))
    }

    /// Verifies any Sui signature scheme (zkLogin, multisig, passkey,
    /// secp256k1/r1, Ed25519) over a personal message, on the full node.
    /// `Ok(false)` means the node judged it invalid.
    pub async fn verify_personal_message(
        &self,
        message: &[u8],
        signature: &[u8],
        author: &Address,
    ) -> Result<bool, Error> {
        // The raw message: the node wraps it as BCS vector<u8> itself (checked
        // against testnet; a pre-wrapped message fails).
        let q = "query($m: Base64!, $s: Base64!, $a: SuiAddress!) { verifySignature(message: $m, signature: $s, intentScope: PERSONAL_MESSAGE, author: $a) { success } }";
        match self
            .query(
                q,
                json!({ "m": b64std(message), "s": b64std(signature), "a": hex0x(author) }),
            )
            .await
        {
            Ok(d) => Ok(d["verifySignature"]["success"].as_bool() == Some(true)),
            // An invalid signature comes back as a GraphQL error: "Verification
            // failed: Signature is not valid: ...".
            // Any other error (rate limit, outage) stays an error, so a valid
            // signature isn't refused for it.
            Err(Error::GraphQl(m)) if m.starts_with("Verification failed") => Ok(false),
            Err(e) => Err(e),
        }
    }
}

/// Milliseconds since the Unix epoch for a GraphQL `DateTime`, such as
/// `2026-12-18T21:24:44.377Z`. Only the UTC `Z` form Sui GraphQL returns.
pub fn parse_datetime_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || !s.ends_with('Z') {
        return None;
    }
    let n = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d) = (n(0..4)?, n(5..7)?, n(8..10)?);
    let (h, mi, sec) = (n(11..13)?, n(14..16)?, n(17..19)?);
    let frac = &s[19..s.len() - 1];
    let ms = match frac.strip_prefix('.') {
        None if frac.is_empty() => 0,
        Some(f) if !f.is_empty() && f.bytes().all(|c| c.is_ascii_digit()) => {
            format!("{:0<3}", &f[..f.len().min(3)])
                .parse::<i64>()
                .ok()?
        }
        _ => return None,
    };
    // Days from civil (Howard Hinnant's algorithm).
    let y = if mo <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((mo + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(((days * 24 + h) * 60 + mi) * 60_000 + sec * 1000 + ms).ok()
}

/// A zkLogin check made live, with the epoch the node checked it in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiveCheck {
    pub valid: bool,
    pub epoch: u64,
    pub epoch_start_ms: u64,
}

/// A Sui epoch and when it started.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SuiEpoch {
    pub id: u64,
    pub start_ms: u64,
}

/// `{ epochId startTimestamp }` of a GraphQL `Epoch`.
fn sui_epoch(epoch: &Value) -> Result<SuiEpoch, Error> {
    Ok(SuiEpoch {
        id: epoch["epochId"]
            .as_u64()
            .ok_or_else(|| Error::Decode("epochId".into()))?,
        start_ms: epoch["startTimestamp"]
            .as_str()
            .and_then(parse_datetime_ms)
            .ok_or_else(|| Error::Decode("startTimestamp".into()))?,
    })
}

impl Sui {
    /// The current Sui epoch and its start, as the node sees them.
    pub async fn current_epoch(&self) -> Result<SuiEpoch, Error> {
        let d = self
            .query("{ epoch { epochId startTimestamp } }", json!({}))
            .await?;
        sui_epoch(&d["epoch"])
    }

    /// The length of a Sui epoch, from the system state's parameters.
    pub async fn epoch_duration_ms(&self) -> Result<u64, Error> {
        let d = self
            .query("{ epoch { systemState { json } } }", json!({}))
            .await?;
        d["epoch"]["systemState"]["json"]["parameters"]["epoch_duration_ms"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| Error::Decode("epoch_duration_ms".into()))
    }

    /// Verifies a signature over a personal message, as `verify_personal_message`
    /// does, and reports the epoch the node checked it in, from the same query.
    /// For zkLogin, whose validity can change when an epoch ends (ADR 0002).
    pub async fn verify_personal_message_live(
        &self,
        message: &[u8],
        signature: &[u8],
        author: &Address,
    ) -> Result<LiveCheck, Error> {
        let q = "query($m: Base64!, $s: Base64!, $a: SuiAddress!) { epoch { epochId startTimestamp } \
                 verifySignature(message: $m, signature: $s, intentScope: PERSONAL_MESSAGE, author: $a) { success } }";
        let resp = self
            .http
            .post_json(
                &self.url,
                &json!({ "query": q, "variables": { "m": b64std(message), "s": b64std(signature), "a": hex0x(author) } }),
            )
            .await?;
        let errors: Vec<&str> = resp["errors"]
            .as_array()
            .map(|e| e.iter().filter_map(|x| x["message"].as_str()).collect())
            .unwrap_or_default();
        // An invalid signature is an error starting "Verification failed". Any
        // other error stays an error, so a valid signature isn't refused for it.
        if let Some(e) = errors
            .iter()
            .find(|m| !m.starts_with("Verification failed"))
        {
            return Err(Error::GraphQl((*e).to_string()));
        }
        let epoch = sui_epoch(&resp["data"]["epoch"])?;
        let valid =
            errors.is_empty() && resp["data"]["verifySignature"]["success"].as_bool() == Some(true);
        Ok(LiveCheck {
            valid,
            epoch: epoch.id,
            epoch_start_ms: epoch.start_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::{Ed25519Signer, Signer};

    #[test]
    fn datetimes() {
        assert_eq!(parse_datetime_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_datetime_ms("2026-12-18T21:24:44.377Z"),
            Some(1_797_629_084_377)
        );
        assert_eq!(
            parse_datetime_ms("2026-09-05T07:24:56.2Z"),
            Some(1_788_593_096_200)
        );
        assert_eq!(
            parse_datetime_ms("2024-02-29T12:00:00.123456Z"),
            Some(1_709_208_000_123)
        );
        assert_eq!(parse_datetime_ms("2026-12-18T21:24:44+00:00"), None);
        assert_eq!(parse_datetime_ms("2026-12-18"), None);
    }

    /// Hits the public testnet endpoint: `cargo test -p voidwire-msg-chain -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn testnet_walrus_state() {
        let sui = Sui::new(TESTNET_GRAPHQL);
        let system =
            parse_address("0x6c2547cbbc38025cf3adac45f63cb0a8d12ecf777cdc75a4971612bf97fdf6af")
                .unwrap();
        let (epoch, pkg) = sui.walrus_state(&system).await.unwrap();
        assert!(epoch > 600, "epoch {epoch}");
        assert_ne!(pkg, [0; 32]);
    }

    #[tokio::test]
    #[ignore]
    async fn testnet_live_check_reads_the_epoch() {
        let sui = Sui::new(TESTNET_GRAPHQL);
        let key = Ed25519Signer::from_seed([7; 32]);
        let msg = b"Voidwire Msg session";
        let sig = key.sign_personal_message(msg);
        let ok = sui
            .verify_personal_message_live(msg, &sig, &key.address())
            .await
            .unwrap();
        assert!(ok.valid);
        assert!(ok.epoch > 1000, "epoch {}", ok.epoch);
        assert!(ok.epoch_start_ms > 1_700_000_000_000);
        let bad = sui
            .verify_personal_message_live(b"tampered", &sig, &key.address())
            .await
            .unwrap();
        assert!(!bad.valid);
        assert_eq!(bad.epoch, ok.epoch);
        assert_eq!(sui.epoch_duration_ms().await.unwrap(), 86_400_000);
        let now = sui.current_epoch().await.unwrap();
        assert_eq!(
            now,
            SuiEpoch {
                id: ok.epoch,
                start_ms: ok.epoch_start_ms
            }
        );
    }

    #[tokio::test]
    #[ignore]
    async fn testnet_verify_signature() {
        let sui = Sui::new(TESTNET_GRAPHQL);
        let key = Ed25519Signer::from_seed([7; 32]);
        let msg = b"Voidwire Msg session\nVersion: 1";
        let sig = key.sign_personal_message(msg);
        assert!(
            sui.verify_personal_message(msg, &sig, &key.address())
                .await
                .unwrap(),
            "valid signature rejected"
        );
        assert!(!sui
            .verify_personal_message(b"tampered", &sig, &key.address())
            .await
            .unwrap());
        assert!(!sui
            .verify_personal_message(msg, &sig, &[1; 32])
            .await
            .unwrap());
    }
}
