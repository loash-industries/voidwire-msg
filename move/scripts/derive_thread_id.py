#!/usr/bin/env python3
"""Compute a Thread's ID before it exists, as thread::derive_thread_id does.

    derive_thread_id.py <original_package_id> <thread_registry_id> <creator> <nonce>

The ID is sui::derived_object::derive_address(registry, ThreadKey { creator,
nonce }), which is

    blake2b256(0xf0 ‖ registry ‖ u64_le(len(k)) ‖ k ‖ bcs(T))

where k is the BCS of ThreadKey (creator's 32 bytes, then nonce as u64_le) and
T is the TypeTag of 0x2::derived_object::DerivedObjectKey<ORIG::thread::ThreadKey>,
with ORIG the package's original ID.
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


def struct_tag(address: bytes, module: str, name: str, params: list[bytes]) -> bytes:
    tag = TYPE_TAG_STRUCT + address + ident(module) + ident(name) + uleb128(len(params))
    return tag + b"".join(params)


def derive_thread_id(package: str, registry: str, creator: str, nonce: int) -> str:
    if not 0 <= nonce < 2**64:
        raise ValueError(f"nonce out of u64 range: {nonce}")
    key = addr(creator) + struct.pack("<Q", nonce)
    thread_key = struct_tag(addr(package), "thread", "ThreadKey", [])
    type_tag = struct_tag(addr("0x2"), "derived_object", "DerivedObjectKey", [thread_key])
    data = CHILD_OBJECT_ID_SCOPE + addr(registry) + struct.pack("<Q", len(key)) + key + type_tag
    return "0x" + hashlib.blake2b(data, digest_size=32).hexdigest()


if __name__ == "__main__":
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    print(derive_thread_id(sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])))
