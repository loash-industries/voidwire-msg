//! Reads of a shared `thread::Thread` and its tables (spec 6.1). Table
//! entries are dynamic fields of the table's UID, named by the key's BCS.

use crate::graphql::Sui;
use crate::objects::{is_thread_type, KeyVersion, MemberInfo, Thread, ThreadObject};
use crate::Error;
use voidwire_msg_protocol::encoding::hex0x;
use voidwire_msg_protocol::Address;

/// The thread, or `None` if no object has that ID. An object of another
/// type, including a `thread::Thread` from another package, is an error.
pub async fn read_thread(
    sui: &Sui,
    original_package: &Address,
    id: &Address,
) -> Result<Option<Thread>, Error> {
    let Some(o) = sui.object(id).await? else {
        return Ok(None);
    };
    if !is_thread_type(&o.type_repr, original_package) {
        return Err(Error::Decode(format!(
            "{} is a {}, not a Thread",
            hex0x(id),
            o.type_repr
        )));
    }
    decode_thread(sui, id, &o.contents).await.map(Some)
}

/// A `Thread` object's contents as a thread. For a versioned-body shell
/// (ADR 0003) this reads the body, a dynamic field of the shell's
/// `Versioned`.
pub async fn decode_thread(sui: &Sui, id: &Address, contents: &[u8]) -> Result<Thread, Error> {
    let obj = ThreadObject::from_bcs(contents)
        .map_err(|e| Error::Decode(format!("Thread {}: {e}", hex0x(id))))?;
    let shell = match obj {
        ThreadObject::Thread(t) => return Ok(t),
        ThreadObject::Shell(s) => s,
    };
    let Some(body) = sui
        .dynamic_field(&shell.body, "u64", &shell.body_version.to_le_bytes())
        .await?
    else {
        // The body is added in the transaction that makes the Thread, so a
        // missing one means the node's index hasn't caught up.
        return Err(Error::GraphQl(format!(
            "Thread {} has no body at version {}; the indexer may be behind",
            hex0x(id),
            shell.body_version
        )));
    };
    Thread::from_body(&shell, &body)
        .map_err(|e| Error::Decode(format!("Thread {} body: {e}", hex0x(id))))
}

/// `keys[v]`, or `None` past the newest version.
pub async fn key_version(sui: &Sui, thread: &Thread, v: u32) -> Result<Option<KeyVersion>, Error> {
    let Some(b) = sui
        .dynamic_field(&thread.keys.id, "u32", &v.to_le_bytes())
        .await?
    else {
        return Ok(None);
    };
    KeyVersion::decode(thread.layout, &b)
        .map(Some)
        .map_err(|e| Error::Decode(format!("KeyVersion {v}: {e}")))
}

/// The address's entry, or `None` if it was never a member. From v0.5 a
/// removed member still has one: check `is_current` or `was_member_at`.
pub async fn member(
    sui: &Sui,
    thread: &Thread,
    who: &Address,
) -> Result<Option<MemberInfo>, Error> {
    let Some(b) = sui
        .dynamic_field(&thread.members.id, "address", who)
        .await?
    else {
        return Ok(None);
    };
    MemberInfo::decode(thread.layout, &b)
        .map(Some)
        .map_err(|e| Error::Decode(format!("MemberInfo {}: {e}", hex0x(who))))
}

/// Every entry of `members`, current or not, up to `max`. `None` if the
/// table holds more.
pub async fn all_members(
    sui: &Sui,
    thread: &Thread,
    max: u64,
) -> Result<Option<Vec<(Address, MemberInfo)>>, Error> {
    if thread.members.size > max {
        return Ok(None);
    }
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let (page, next) = sui
            .dynamic_fields(&thread.members.id, cursor.as_deref())
            .await?;
        for (name, value) in page {
            let who: Address = name
                .as_slice()
                .try_into()
                .map_err(|_| Error::Decode("member key isn't an address".into()))?;
            let info = MemberInfo::decode(thread.layout, &value)
                .map_err(|e| Error::Decode(format!("MemberInfo {}: {e}", hex0x(&who))))?;
            out.push((who, info));
        }
        if next.is_none() || out.len() as u64 > max {
            break;
        }
        cursor = next;
    }
    if out.len() as u64 > max {
        return Ok(None);
    }
    // The object says how many entries there are; fewer means the node's
    // index hasn't caught up. Reading that as "not a member" would be wrong.
    if (out.len() as u64) < thread.members.size {
        return Err(Error::GraphQl(format!(
            "members table of {} has {} entries but {} were listed; the indexer may be behind",
            hex0x(&thread.id),
            thread.members.size,
            out.len()
        )));
    }
    Ok(Some(out))
}
