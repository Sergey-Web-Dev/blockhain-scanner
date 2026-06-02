# Protocol Hardening (Part 3)

## The gaps in the original protocol

The original VaultSwap protocol modelled only the happy path: `SwapRequested →
FundsLocked → SwapSettled`. Two assumptions baked into that design break down on
a real chain / real finance platform:

1. **Locking always succeeds.** In reality a vault can fail to lock funds —
   insufficient liquidity, a paused vault, a failed allowance. The swap is then
   dead, but the protocol has no event to say so. The scanner would keep the
   swap "pending" forever, leaking state and never notifying anyone.

2. **A requested swap always runs to settlement.** Users change their minds and
   protocols halt swaps for risk/compliance reasons. Without a cancellation
   event there is no on-chain way to express "this swap stopped early," so again
   the scanner waits forever.

A third, structural gap follows from these: the old `SwapNotification` **required**
`requested`, `fundsLocked` and `settled` to all be present. A swap that ends
without locking or settling simply cannot be represented, so the scanner had no
honest way to report it.

## What I added

### New events (`src/types.ts`)

```ts
FundsLockFailedEvent { swapId, vault, reason, ... }            // terminal at step 2
SwapCancelledEvent   { swapId, cancelledBy: 'user'|'protocol', reason, ... } // terminal pre-settle
```

Both are **terminal**: once seen (with a correlated request) the swap is closed.

- `FundsLockFailed` carries `reason` for observability/alerting and the `vault`
  that failed, so liquidity problems can be attributed.
- `SwapCancelled` distinguishes `user` vs `protocol` cancellation, because the
  two have very different downstream handling (a protocol halt is an incident; a
  user cancel is routine). `reason` is free-text for the same reason.

### Redesigned notification: a discriminated union

`SwapOutcome` grew from `'filled' | 'expired'` to also include `'lock_failed'`
and `'cancelled'`. `SwapNotification` is now a **discriminated union on
`outcome`**, where each variant carries exactly the events that actually
occurred:

```ts
type SwapNotification =
  | SwapSettledNotification    // outcome 'filled'|'expired'  → requested + fundsLocked + settled
  | SwapLockFailedNotification // outcome 'lock_failed'       → requested + lockFailed
  | SwapCancelledNotification  // outcome 'cancelled'         → requested + cancelled + (optional fundsLocked)
```

`requested` is the only field common to every variant — a notification is only
emitted once the originating request has been correlated, so it is always
present, while the remaining fields are scoped to the variant where they make
sense.

## Trade-offs considered

**Discriminated union vs. one interface with optional fields.**
The simpler option was a single interface with `fundsLocked?`, `settled?`,
`lockFailed?`, `cancelled?` all optional. I rejected it: it makes illegal states
representable (a `filled` notification with no `settled`, a `lock_failed` with a
`settled`) and pushes runtime null-checks onto every consumer. The union makes
the type system enforce "a `filled` notification *has* a settlement, a
`lock_failed` *cannot*," which is exactly the correctness property hardening is
about. The cost is that consumers must narrow on `outcome` (see
`ConsoleNotifier` in `src/index.ts`) — a price worth paying.

**`fundsLocked` is optional only on the cancelled variant.** A cancellation can
happen before *or* after funds are locked, and that distinction matters
operationally (locked funds must be released). So the cancelled notification
carries the lock when present. A lock *failure*, by contrast, means funds were
never locked, so that variant has no `fundsLocked` field at all.

**Mutual exclusivity is enforced in the scanner, not the type.** The protocol
can't stop a malicious/buggy chain emitting, say, both `SwapCancelled` and
`SwapSettled` for one id. The scanner resolves this deterministically. Across
blocks, the first terminal event to be processed wins. Within a *single* block
the scanner first sorts the block's events by `APPLY_RANK` so that `SwapSettled`
is applied ahead of a competing `SwapCancelled` / `FundsLockFailed` — i.e.
**settlement genuinely outranks same-block terminals** (not merely as a side
effect of log order). Once a terminal is correlated the swap is reserved and all
further events for that id are ignored, keeping "exactly one notification per
swap" true even on a misbehaving chain.

**Settlement still requires a prior lock.** A `SwapSettled` with no observed
`FundsLocked` is treated as an anomaly (logged, not emitted) rather than
inventing a notification — settling unlocked funds is not a real protocol path,
so the likely cause is a scanner that started mid-operation.

## How this composes with Parts 1–2

The hardening reuses the existing machinery rather than special-casing:

- **Finality / reorgs:** terminal events are only acted on once their block is
  within `safeTip` (buried by `confirmations`), and reorg rollback now reverts
  `lockFailed` / `cancelled` alongside the other steps. A reorg that swaps a
  cancellation for a settlement therefore produces the canonical outcome (tested).
- **Idempotency / restart:** an atomic `markNotifiedIfAbsent` reservation (a
  compare-and-set on the notified ledger) guarantees a single emission per swap
  even when two instances reach the terminal concurrently. Delivery is then
  **at-least-once**: the notification is written to a persistent outbox *before*
  the notifier is called, so a notifier outage is retried on a later pass rather
  than silently dropped. Consumers must therefore be idempotent (dedupe on
  `swapId` + `outcome`).
- **Orphans:** a terminal event whose request was never seen is logged and
  skipped (it began before the scan window); in production these are reaped by a
  TTL sweep over pending state.

## What I would add next (out of scope here)

- An explicit **timeout/expiry** terminal for swaps that are requested and never
  reach any terminal event, so pending state is bounded without relying on a
  separate TTL sweep. (Part 4's loan `defaulted` outcome is the same shape.)
- **Fund-release tracking** after a post-lock cancellation, to confirm the
  locked funds were actually returned.
- A **collateral / bond as a finalization guarantee.** Right now nothing
  *economically* forces a requested swap to reach a terminal state — a vault can
  simply go silent after `SwapRequested`, leaving the swap stuck until a timeout
  reaps it. I would have the counterparty (the vault, and/or the user) post a
  `collateralAmount` at request time, recorded on `SwapRequested`. The collateral
  is returned on any legitimate terminal event (`filled`, `expired`,
  `lock_failed`, `cancelled`) but **slashed/forfeited if the swap is not
  finalized within a deadline**. This turns "please finalize" into a financial
  incentive, so honest finalization becomes the rational default and the scanner
  sees far fewer abandoned swaps. It also gives the protocol a funded source to
  compensate the wronged party on a stall. The trade-offs: it raises the capital
  cost of participating (collateral is locked for the swap's lifetime), and it
  adds a new event (`CollateralSlashed` / `CollateralReleased`) plus a
  notification field so downstream systems can reconcile the bond — i.e. more
  protocol surface for the scanner to correlate and for the type system to model.

## Here are a few of my suggestions for improvement:

A review flagged a set of durability gaps. The changes below close them and apply
equally to the swap and loan scanners.

- **Safe finality default.** `confirmations` previously defaulted to `0`, so
  notifications could fire at the unstable tip. It now defaults to
  `DEFAULT_CONFIRMATIONS = 12`; callers that genuinely want tip behaviour (tests,
  the finite-fixture demo) opt into `0` explicitly.
- **Restart-durable reorg detection.** Block hashes *and* the events applied from
  each block are journalled in the store (`recordBlock` / `getApplied`), bounded
  by `reorgWindow`. A reorg that straddles a restart is detected and rolled back
  by a brand-new instance, because the parent-hash chain no longer lives only in
  process memory.
- **Reorg parity for loans.** The loan scanner gained the same parent-hash check
  and rollback as the swap scanner. This matters most for `defaulted`, which is
  emitted purely from block height and is therefore the most reorg-sensitive
  outcome.
- **Parallel-safe single emission.** Emission goes through an atomic
  `markNotifiedIfAbsent` reservation, replacing the previous non-atomic
  check-then-set. In production this maps to a unique-constraint `INSERT` /
  `SETNX`.
- **At-least-once delivery via an outbox.** The notification is persisted to an
  outbox before delivery; failures stay queued and are retried on the next pass
  (and after a restart). This replaces the old "mark-then-notify" path that
  dropped notifications on a notifier outage.
- **Continuous polling loop.** `start()` remains a single, testable catch-up pass;
  `poll(intervalMs)` / `stop()` provide the long-running live-monitor loop.

### Still out of scope

- **Unbounded pending state.** A swap/loan that never reaches a terminal still
  leaks pending state; a TTL sweep (or the collateral mechanism above) would bound
  it.
- **`checkDefaults` is O(pending) per block.** Fine at current scale; at 400ms
  blocks it would want a due-block index instead of a full scan.
