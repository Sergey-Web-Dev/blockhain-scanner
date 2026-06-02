# Multi-Block Operation Scanner

Correlates multi-step blockchain operations (VaultSwap swaps, and loans) across
many blocks and emits exactly one notification when an operation reaches a final
state — durably, and safely against an unreliable node and chain reorgs.

> The original take-home brief lives in [TASK.md](TASK.md).

## Quick start

```bash
npm install
npm test     # full Jest suite
npm start    # run both scanners against the sample fixtures
npx tsc --noEmit   # type-check only
```

`npm start` drives the finite demo fixtures in [src/fixtures/chain.ts](src/fixtures/chain.ts)
and prints a `[NOTIFICATION]` block per completed operation. (The demo passes
`confirmations: 0` because the fixtures are short; see finality below.)

## Main modules

| Module | Responsibility |
|--------|----------------|
| [src/scanner.ts](src/scanner.ts) | `VaultSwapScanner` — correlates `SwapRequested → FundsLocked → SwapSettled` (plus lock-failure / cancellation terminals) and emits a `SwapNotification`. |
| [src/loanScanner.ts](src/loanScanner.ts) | `LoanScanner` — correlates `LoanRequested → LoanRepaid`, and emits `defaulted` from block height when `dueBlock` passes. |
| [src/stateStore.ts](src/stateStore.ts) / [src/loanStateStore.ts](src/loanStateStore.ts) | Pluggable persistence behind an interface: checkpoint, pending state, the notified ledger, the reorg journal, and the delivery outbox. Ships with in-memory implementations; a real deployment swaps in a DB. |
| [src/types.ts](src/types.ts) / [src/loanTypes.ts](src/loanTypes.ts) | Domain events and the discriminated-union notifications. |
| [src/retry.ts](src/retry.ts) | Exponential backoff (`withRetry`) wrapping every node call. |
| [src/node.ts](src/node.ts) | `SimulatedNode` — the in-memory `IBlockchainNode` used by the demo and tests. |
| [src/index.ts](src/index.ts) | Demo runner. |

Design rationale and trade-offs are documented in [PROTOCOL.md](PROTOCOL.md).

## How a scan works

`start()` is a single, idempotent catch-up pass that drains up to the *safe tip*
(`latest − confirmations`) and returns — this is the unit the tests drive.
`poll(intervalMs)` / `stop()` wrap that pass in the long-running live monitor.

## Edge cases worth attention

These are the durability behaviours to scrutinise (see [PROTOCOL.md](PROTOCOL.md)
"Audit remediation" for the why):

- **Finality default.** `confirmations` defaults to a safe `12`; nothing is
  emitted at the unstable tip. Tests/demo opt into `0` explicitly.
- **Reorg handling — restart-durable.** Block hashes *and* the events applied per
  block are journalled in the store, so a reorg is detected and rolled back even
  by a brand-new process after a restart. Both scanners share this; a loan
  `defaulted` (emitted purely from height) is the most reorg-sensitive outcome.
- **Parallel instances.** Emission goes through an atomic `markNotifiedIfAbsent`
  reservation (CAS), so two instances sharing a store cannot double-emit.
- **At-least-once delivery.** Notifications are written to a persistent outbox
  *before* the notifier is called; a notifier outage is retried on a later pass
  instead of being dropped. **Consumers must be idempotent** (dedupe on id +
  outcome).
- **Same-block terminal tie-break.** If a settlement and a competing terminal
  land in the same block, settlement wins — enforced by ordering, not log order.
- **Late start / orphans.** A terminal whose originating request was never seen
  is logged and skipped, never half-emitted.
- **Node unreliability.** Every node call is retried with backoff; persistent
  failure surfaces as a thrown error rather than a silent gap.

### Known limitations (out of scope)

- Pending state for an operation that never terminates is not bounded (no TTL).
- `LoanScanner.checkDefaults` scans all pending loans per block (O(pending)).
