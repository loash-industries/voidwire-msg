# ADR 0003: A versioned body for `Thread`

| | |
|---|---|
| Status | Proposed |
| Date | 2026-12-19 |
| Changes | Spec 6.1 and 6.3 |
| Split from | [ADR 0001](0001-ou-stake-scope.md), which first proposed it |

## Context

The package's identifiers freeze at the end of M0. After that, upgrades use Sui's `compatible` policy, and a struct's layout can't change (spec 6.3). A new field goes in a dynamic field keyed by a registry name, as the `members-ou` scope's fields do.

That covers adding a field. It doesn't cover changing or removing one that `Thread` already has.

ADR 0001 proposed the answer below alongside the `ou-stake` scope. The scope doesn't need it, since its new fields go in with a fresh publish before the freeze. So it's here, to be decided on its own.

## Decision

`Thread` becomes a thin shell around a versioned body: `Thread { id, inner: sui::versioned::Versioned }`, holding `ThreadV1` today. A later package version migrates a thread to `ThreadV2` in its `migrate` call.

This is separate from the existing `version` field, which gates rules, not layout (6.3). That field moves into the body.

Dynamic fields remain for small additions.

## To settle before accepting

1. **What the approve functions do with a thread nobody has migrated.** Spec 6.3 says read-only checks, `seal_approve` included, don't check the version, so keys stay available while objects migrate. An approve function is read-only and can't migrate a thread itself. So once `ThreadV2` exists, one of these has to hold:
   - The approve functions read every body version ever published. This keeps the promise in 6.3, and costs a second read path for each old layout, for good.
   - A reader migrates the thread before asking Seal. This breaks the promise, and costs a transaction.

   The first is the one to take unless the read paths prove too costly.

2. **Where the body lives.** `Versioned` keeps the body as a dynamic field of its own UID. That UID is made when the thread is created and can't be derived from the thread's ID. So a reader fetches the Thread first and the body second, one after the other. A dynamic field on the Thread's own UID, keyed by the layout version, has an ID anyone can derive from the thread's ID, so a reader fetches both at once. The price is not using the framework's type.

## Spec changes

| Section | Change |
|---|---|
| 6.1 thread | `Thread` as a shell, and `ThreadV1` holding today's fields |
| 6.3 version and upgrades | Layout versioning through the versioned body. Dynamic fields remain for small additions. What approve functions do with an unmigrated thread |

## Consequences

**What gets better**

- A field of `Thread` can change or go after the freeze, without a new package.

**What it costs**

- **One more read per thread.** On chain, every call loads the body as a dynamic field, approve functions included. Off chain, a reader fetches the body after the Thread, unless point 2 above goes the other way.
- **A little more storage per thread, in every scope.** About 0.002 SUI, by a byte count of the extra object. It isn't measured.
- **Every function that touches a thread goes through the body.** That's every function in the module.
- **Old layouts are read for good**, if point 1 above goes the first way.

## Not decided here

- Whether `GatewayCap` and `ThreadRegistry` get the same treatment.
