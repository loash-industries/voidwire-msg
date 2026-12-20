/// Package version gate (spec 6.3).
///
/// A `Thread`'s body (`ThreadV1`) and `GatewayCap` record the package version
/// that last migrated them. Mutating functions abort unless that equals `VERSION`, so after an
/// upgrade nobody can use an old package version to get around new rules.
/// Read-only checks, `seal_approve` included, don't check the version, so keys
/// stay available while objects migrate.
module voidwire_msg::version;

/// Bumped by every upgrade that changes a rule.
const VERSION: u64 = 1;

/// The object was made or migrated by a different package version.
const EWrongVersion: u64 = 0;
/// `migrate` was called on an object that is already current.
const ENotUpgrade: u64 = 1;

/// The version this package build enforces.
public fun current(): u64 { VERSION }

public(package) fun assert_current(object_version: u64) {
    assert!(object_version == VERSION, EWrongVersion);
}

public(package) fun assert_upgrade(object_version: u64) {
    assert!(object_version < VERSION, ENotUpgrade);
}
