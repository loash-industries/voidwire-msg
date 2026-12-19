/// Localnet mock of walrus::blob.
///
/// The struct layout and the read accessors match the real module, so
/// `voidwire_msg::gateway::announce` compiles and behaves the same against
/// either. The constructors below don't exist in real Walrus: a gateway's
/// `local` storage mode calls `new_certified` where it would otherwise
/// register, upload and certify.
module walrus::blob;

use walrus::storage_resource::{Self, Storage};

const ENotCertified: u64 = 0;
const EAlreadyCertified: u64 = 5;

public struct Blob has key, store {
    id: UID,
    registered_epoch: u32,
    blob_id: u256,
    size: u64,
    encoding_type: u8,
    certified_epoch: Option<u32>,
    storage: Storage,
    deletable: bool,
}

// === Accessors, as in real Walrus ===

public fun object_id(self: &Blob): ID { object::id(self) }

public fun registered_epoch(self: &Blob): u32 { self.registered_epoch }

public fun blob_id(self: &Blob): u256 { self.blob_id }

public fun size(self: &Blob): u64 { self.size }

public fun encoding_type(self: &Blob): u8 { self.encoding_type }

public fun certified_epoch(self: &Blob): &Option<u32> { &self.certified_epoch }

public fun storage(self: &Blob): &Storage { &self.storage }

public fun is_deletable(self: &Blob): bool { self.deletable }

public fun end_epoch(self: &Blob): u32 { self.storage.end_epoch() }

// === Mock-only constructors ===

/// A registered blob that isn't certified yet. Its storage starts at epoch 0.
public fun new_registered(
    blob_id: u256,
    size: u64,
    end_epoch: u32,
    ctx: &mut TxContext,
): Blob {
    Blob {
        id: object::new(ctx),
        registered_epoch: 0,
        blob_id,
        size,
        encoding_type: 1,
        certified_epoch: option::none(),
        storage: storage_resource::new(0, end_epoch, size, ctx),
        deletable: false,
    }
}

/// A blob registered and certified at epoch 0. The caller transfers it, for
/// example to the sealer, in the same PTB.
public fun new_certified(
    blob_id: u256,
    size: u64,
    end_epoch: u32,
    ctx: &mut TxContext,
): Blob {
    let mut blob = new_registered(blob_id, size, end_epoch, ctx);
    blob.certified_epoch = option::some(0);
    blob
}

/// Certify a registered blob at `epoch`.
public fun certify(self: &mut Blob, epoch: u32) {
    assert!(self.certified_epoch.is_none(), EAlreadyCertified);
    self.certified_epoch = option::some(epoch);
}

/// Mock-only: make the blob deletable or permanent.
public fun mock_set_deletable(self: &mut Blob, deletable: bool) {
    self.deletable = deletable;
}

/// Mock of `walrus::blob::burn`.
public fun burn(self: Blob) {
    let Blob { id, storage, .. } = self;
    id.delete();
    storage.destroy();
}

/// Aborts unless the blob is certified. Mirrors the real package's check.
public fun assert_certified(self: &Blob) {
    assert!(self.certified_epoch.is_some(), ENotCertified);
}
