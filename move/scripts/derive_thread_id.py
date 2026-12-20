#!/usr/bin/env python3
"""Compute a Thread's ID before it exists, as the thread module does.

    derive_thread_id.py <original_package_id> <thread_registry_id> <creator> <nonce>
    derive_thread_id.py ou-stake <original_package_id> <thread_registry_id> <ou> <min_power> <name>
    derive_thread_id.py ou-named <original_package_id> <thread_registry_id> <ou> <name>

The first form is thread::derive_thread_id, for a thread made with a nonce:
sui::derived_object::derive_address(registry, ThreadKey { creator, nonce }),
which is

    blake2b256(0xf0 ‖ registry ‖ u64_le(len(k)) ‖ k ‖ bcs(T))

where k is the BCS of ThreadKey (creator's 32 bytes, then nonce as u64_le) and
T is the TypeTag of 0x2::derived_object::DerivedObjectKey<ORIG::thread::ThreadKey>,
with ORIG the package's original ID.

The other two are thread::derive_scoped_thread_id, for a thread found by name
(ADR 0001): the same hash over ScopedThreadKey { scope, scope_data, name },
BCS of two strings around a byte vector, each with a ULEB128 length. An
"ou-stake" thread's scope_data is BCS of OuStakeScope { ou, min_power }: the
OU's 32 bytes, then min_power as u64_le. A named "ou" thread's is the OU's 32
bytes.
"""
import hashlib
import struct
import sys

CHILD_OBJECT_ID_SCOPE = b"\xf0"
TYPE_TAG_STRUCT = b"\x07"


def addr(hex_str: str) -> bytes:
    h = hex_str.lower().removeprefix("0x")
    if not 0 < len(h) <= 64 or any(c not in "0123456789abcdef" for c in h):
        raise ValueError(f"not a 32-byte address: {hex_str}")
    return bytes.fromhex(h.rjust(64, "0"))


def uleb128(n: int) -> bytes:
    out = bytearray()
    while True:
        byte = n & 0x7F
        n >>= 7
        if n:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def ident(s: str) -> bytes:
    b = s.encode()
    return uleb128(len(b)) + b


def byte_vector(b: bytes) -> bytes:
    return uleb128(len(b)) + b


def struct_tag(address: bytes, module: str, name: str, params: list[bytes]) -> bytes:
    tag = TYPE_TAG_STRUCT + address + ident(module) + ident(name) + uleb128(len(params))
    return tag + b"".join(params)


def derive(package: str, registry: str, key_name: str, key: bytes) -> str:
    key_tag = struct_tag(addr(package), "thread", key_name, [])
    type_tag = struct_tag(addr("0x2"), "derived_object", "DerivedObjectKey", [key_tag])
    data = CHILD_OBJECT_ID_SCOPE + addr(registry) + struct.pack("<Q", len(key)) + key + type_tag
    return "0x" + hashlib.blake2b(data, digest_size=32).hexdigest()


def derive_thread_id(package: str, registry: str, creator: str, nonce: int) -> str:
    if not 0 <= nonce < 2**64:
        raise ValueError(f"nonce out of u64 range: {nonce}")
    return derive(package, registry, "ThreadKey", addr(creator) + struct.pack("<Q", nonce))


def is_name(name: str) -> bool:
    """A name as spec 5 defines one: [a-z0-9][a-z0-9._-]*, 1 to 64 bytes."""
    b = name.encode()
    first = "abcdefghijklmnopqrstuvwxyz0123456789"
    return 0 < len(b) <= 64 and name[0] in first and all(c in first + "._-" for c in name)


def derive_scoped_thread_id(package: str, registry: str, scope: str, scope_data: bytes, name: str) -> str:
    if not is_name(name):
        raise ValueError(f"not a name (spec 5): {name!r}")
    key = ident(scope) + byte_vector(scope_data) + ident(name)
    return derive(package, registry, "ScopedThreadKey", key)


def ou_stake_scope_data(ou: str, min_power: int) -> bytes:
    if not 0 <= min_power < 2**64:
        raise ValueError(f"min_power out of u64 range: {min_power}")
    return addr(ou) + struct.pack("<Q", min_power)


if __name__ == "__main__":
    args = sys.argv[1:]
    if len(args) == 4:
        print(derive_thread_id(args[0], args[1], args[2], int(args[3])))
    elif len(args) == 6 and args[0] == "ou-stake":
        _, package, registry, ou, min_power, name = args
        print(derive_scoped_thread_id(package, registry, "ou-stake", ou_stake_scope_data(ou, int(min_power)), name))
    elif len(args) == 5 and args[0] == "ou-named":
        _, package, registry, ou, name = args
        print(derive_scoped_thread_id(package, registry, "ou", addr(ou), name))
    else:
        sys.exit(__doc__)
