import { ScannerOptions, VaultSwapScanner } from '../src/scanner';
import { SimulatedNode } from '../src/node';
import { InMemorySwapStateStore } from '../src/stateStore';
import { Block, IBlockchainNode, INotifier, RawLog, SwapNotification } from '../src/types';

// Production defaults confirmations to a safe non-zero value
function makeScanner(
  node: IBlockchainNode,
  notifier: INotifier,
  startBlock = 0,
  options: ScannerOptions = {},
): VaultSwapScanner {
  return new VaultSwapScanner(node, notifier, startBlock, { confirmations: 0, ...options });
}

// ── Test helpers ──────────────────────────────────────────────────────────────

class CapturingNotifier implements INotifier {
  public notifications: SwapNotification[] = [];
  async notify(n: SwapNotification): Promise<void> {
    this.notifications.push(n);
  }
}

class ThrowingNotifier implements INotifier {
  async notify(): Promise<void> {
    throw new Error('delivery failed');
  }
}

function makeLogger() {
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    warns,
    errors,
    log: (...a: unknown[]) => logs.push(a.join(' ')),
    warn: (...a: unknown[]) => warns.push(a.join(' ')),
    error: (...a: unknown[]) => errors.push(a.join(' ')),
  };
}

const FAST_RETRY = { retries: 5, baseDelayMs: 0, maxDelayMs: 0 };

const VAULT = '0xVaultSwap';

function requested(swapId: string, over: Record<string, string> = {}): RawLog {
  return {
    address: VAULT,
    event: 'SwapRequested',
    args: { swapId, user: '0xUser', tokenIn: 'LTC', tokenOut: 'BTC', amountIn: '100', txHash: `0xreq_${swapId}`, ...over },
  };
}

function locked(swapId: string, over: Record<string, string> = {}): RawLog {
  return {
    address: VAULT,
    event: 'FundsLocked',
    args: { swapId, vault: '0xVault', amountIn: '100', txHash: `0xlock_${swapId}`, ...over },
  };
}

function settled(swapId: string, status: 'filled' | 'expired' = 'filled', over: Record<string, string> = {}): RawLog {
  return {
    address: VAULT,
    event: 'SwapSettled',
    args: { swapId, amountOut: '99', status, txHash: `0xsettle_${swapId}`, ...over },
  };
}

function lockFailed(swapId: string, reason = 'insufficient liquidity', over: Record<string, string> = {}): RawLog {
  return {
    address: VAULT,
    event: 'FundsLockFailed',
    args: { swapId, vault: '0xVault', reason, txHash: `0xfail_${swapId}`, ...over },
  };
}

function cancelled(swapId: string, cancelledBy: 'user' | 'protocol' = 'user', over: Record<string, string> = {}): RawLog {
  return {
    address: VAULT,
    event: 'SwapCancelled',
    args: { swapId, cancelledBy, reason: 'changed mind', txHash: `0xcancel_${swapId}`, ...over },
  };
}

function blk(number: number, logs: RawLog[], hash = `0xh${number}`, parentHash = `0xh${number - 1}`): Block {
  return { number, hash, parentHash, logs };
}

class SwitchableNode implements IBlockchainNode {
  private blocks: Map<number, Block>;
  constructor(blocks: Block[], private latest: number) {
    this.blocks = new Map(blocks.map((b) => [b.number, b]));
  }
  setChain(blocks: Block[], latest: number): void {
    this.blocks = new Map(blocks.map((b) => [b.number, b]));
    this.latest = latest;
  }
  setLatest(latest: number): void {
    this.latest = latest;
  }
  async getLatestBlockNumber(): Promise<number> {
    return this.latest;
  }
  async getBlock(n: number): Promise<Block> {
    const b = this.blocks.get(n);
    if (!b) throw new Error(`Block ${n} not found`);
    return b;
  }
}

class FlakyNode implements IBlockchainNode {
  constructor(private inner: IBlockchainNode, private failures: number) {}
  async getLatestBlockNumber(): Promise<number> {
    return this.inner.getLatestBlockNumber();
  }
  async getBlock(n: number): Promise<Block> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('transient RPC error');
    }
    return this.inner.getBlock(n);
  }
}

// ── Happy path & correlation ──────────────────────────────────────────────────

describe('happy path & correlation', () => {
  test('emits one filled notification for a swap completing across three blocks', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0]).toMatchObject({
      swapId: 'swap-1',
      outcome: 'filled',
      requested: { blockNumber: 1 },
      fundsLocked: { blockNumber: 2 },
      settled: { blockNumber: 3 },
    });
  });

  test('propagates the "expired" outcome', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'expired')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('expired');
  });

  test('correlates by swapId across interleaved swaps in shared blocks', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('A'), requested('B')]),
      blk(2, [locked('B'), locked('A')]),
      blk(3, [settled('A', 'filled'), settled('B', 'expired')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    const byId = Object.fromEntries(notifier.notifications.map((n) => [n.swapId, n.outcome]));
    expect(notifier.notifications).toHaveLength(2);
    expect(byId).toEqual({ A: 'filled', B: 'expired' });
  });

  test('correlates events separated by long gaps and empty blocks', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, []),
      blk(3, []),
      blk(4, [locked('swap-1')]),
      blk(5, []),
      blk(6, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].swapId).toBe('swap-1');
  });

  test('does not emit while a swap is still in flight (no settle yet)', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([blk(1, [requested('swap-1')]), blk(2, [locked('swap-1')])]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(0);
  });
});

// ── Idempotency & restart safety ────────────────────────────────────────────

describe('idempotency & restart safety', () => {
  test('re-running start() on the same chain does not re-emit', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);
    const scanner = makeScanner(node, notifier, 0);

    await scanner.start();
    await scanner.start();

    expect(notifier.notifications).toHaveLength(1);
  });

  test('a restarted scanner sharing the store does not emit duplicates', async () => {
    const store = new InMemorySwapStateStore();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    const first = new CapturingNotifier();
    await makeScanner(node, first, 0, { store }).start();
    expect(first.notifications).toHaveLength(1);

    const second = new CapturingNotifier();
    await makeScanner(node, second, 0, { store }).start();
    expect(second.notifications).toHaveLength(0);
  });

  test('restart-safety for an in-flight swap relies on the shared store, not the start block', async () => {
    const store = new InMemorySwapStateStore();
    const node = new SwitchableNode([blk(1, [requested('swap-1')]), blk(2, [locked('swap-1')])], 2);

    const first = new CapturingNotifier();
    await makeScanner(node, first, 0, { store }).start();
    expect(first.notifications).toHaveLength(0);

    node.setChain(
      [blk(1, [requested('swap-1')]), blk(2, [locked('swap-1')]), blk(3, [settled('swap-1', 'filled')])],
      3,
    );

    const second = new CapturingNotifier();
    await makeScanner(node, second, 0, { store }).start();
    expect(second.notifications).toHaveLength(1);
    expect(second.notifications[0].swapId).toBe('swap-1');
  });
});

// ── Finality / confirmations ────────────────────────────────────────────────

describe('finality / confirmations', () => {
  test('does not emit for a settle that is not yet buried by `confirmations`', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0, { confirmations: 2 }).start();

    expect(notifier.notifications).toHaveLength(0);
  });

  test('emits once enough confirmations arrive on a later pass', async () => {
    const notifier = new CapturingNotifier();
    const node = new SwitchableNode(
      [blk(1, [requested('swap-1')]), blk(2, [locked('swap-1')]), blk(3, [settled('swap-1', 'filled')])],
      3,
    );
    const scanner = makeScanner(node, notifier, 0, { confirmations: 1 });

    await scanner.start();
    expect(notifier.notifications).toHaveLength(0);

    node.setLatest(4);
    await scanner.start();
    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].swapId).toBe('swap-1');
  });
});

// ── Node reliability ─────────────────────────────────────────────────────────

describe('node reliability', () => {
  test('rides out transient node failures via retry', async () => {
    const notifier = new CapturingNotifier();
    const inner = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);
    const node = new FlakyNode(inner, 2);

    await makeScanner(node, notifier, 0, { retry: FAST_RETRY }).start();

    expect(notifier.notifications).toHaveLength(1);
  });

  test('gives up and surfaces the error when the node never recovers', async () => {
    const notifier = new CapturingNotifier();
    const inner = new SimulatedNode([blk(1, [requested('swap-1')])]);
    const node = new FlakyNode(inner, 99);

    await expect(
      makeScanner(node, notifier, 0, { retry: { retries: 2, baseDelayMs: 0, maxDelayMs: 0 } }).start(),
    ).rejects.toThrow();
  });

  test('redelivers from the outbox after a notifier outage (at-least-once)', async () => {
    const store = new InMemorySwapStateStore();
    const logger = makeLogger();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    // Suggestions: A delivery failure is non-fatal: the scan completes, the notification stays queued.
    await makeScanner(node, new ThrowingNotifier(), 0, { store, logger }).start();
    expect(logger.errors.some((e) => e.includes('swap-1') && e.includes('retry'))).toBe(true);

    const recovered = new CapturingNotifier();
    await makeScanner(node, recovered, 0, { store }).start();
    expect(recovered.notifications).toHaveLength(1);
    expect(recovered.notifications[0].swapId).toBe('swap-1');
  });
});

// ── Reorg handling ───────────────────────────────────────────────────────────

describe('reorg handling', () => {
  test('detects a reorg, rolls back unfinalised state, and recovers on the canonical chain', async () => {
    const notifier = new CapturingNotifier();
    const logger = makeLogger();

    const node = new SwitchableNode(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xA2', '0xA1'),
        blk(3, [], '0xA3', '0xA2'),
      ],
      3,
    );
    const scanner = makeScanner(node, notifier, 0, { logger });

    await scanner.start();
    expect(notifier.notifications).toHaveLength(0);

    node.setChain(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xB2', '0xA1'),
        blk(3, [settled('swap-1', 'filled')], '0xB3', '0xB2'),
        blk(4, [], '0xB4', '0xB3'),
      ],
      4,
    );

    await scanner.start();

    expect(logger.warns.some((w) => w.includes('reorg detected'))).toBe(true);
    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].swapId).toBe('swap-1');
  });

  test('a reorg that drops a competing settle yields the canonical outcome only', async () => {
    const notifier = new CapturingNotifier();
    const node = new SwitchableNode(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xA2', '0xA1'),
        blk(3, [settled('swap-1', 'expired')], '0xA3', '0xA2'),
      ],
      3,
    );
    const scanner = makeScanner(node, notifier, 0, { confirmations: 1 });

    await scanner.start();
    expect(notifier.notifications).toHaveLength(0);

    node.setChain(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xB2', '0xA1'),
        blk(3, [settled('swap-1', 'filled')], '0xB3', '0xB2'),
        blk(4, [], '0xB4', '0xB3'),
      ],
      4,
    );

    await scanner.start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('filled');
  });

  test('flags a reorg that invalidates an already-emitted notification', async () => {
    const notifier = new CapturingNotifier();
    const logger = makeLogger();

    const node = new SwitchableNode(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xA2', '0xA1'),
        blk(3, [settled('swap-1', 'filled')], '0xA3', '0xA2'),
      ],
      3,
    );
    const scanner = makeScanner(node, notifier, 0, { logger });

    await scanner.start();
    expect(notifier.notifications).toHaveLength(1);

    node.setChain(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xA2', '0xA1'),
        blk(3, [settled('swap-1', 'filled')], '0xB3', '0xA2'),
        blk(4, [], '0xB4', '0xB3'),
      ],
      4,
    );

    await scanner.start();

    expect(notifier.notifications).toHaveLength(1);
    expect(logger.errors.some((e) => e.includes('swap-1') && e.includes('already-emitted'))).toBe(true);
  });
});

// ── Block & event parsing ────────────────────────────────────────────────────

describe('block & event parsing', () => {
  test('ignores logs from other contracts and unknown event types', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [
        { address: '0xSomethingElse', event: 'SwapRequested', args: { swapId: 'swap-1' } },
        { address: VAULT, event: 'UnknownEvent', args: { swapId: 'swap-1' } },
        requested('swap-1'),
      ]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].swapId).toBe('swap-1');
  });

  test('ignores duplicate steps for the same swap (keeps the first)', async () => {
    const notifier = new CapturingNotifier();
    const logger = makeLogger();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1', { amountIn: '100' }), requested('swap-1', { amountIn: '999' })]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0, { logger }).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].requested.amountIn).toBe('100');
    expect(logger.warns.some((w) => w.includes('duplicate SwapRequested'))).toBe(true);
  });

  test('handles empty blocks and a chain with no VaultSwap activity', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([blk(1, []), blk(2, []), blk(3, [])]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(0);
  });
});

// ── Orphans & partial swaps ──────────────────────────────────────────────────

describe('orphans & partial swaps', () => {
  test('does not emit for a settle whose earlier steps were never seen', async () => {
    const notifier = new CapturingNotifier();
    const logger = makeLogger();
    const node = new SimulatedNode([blk(1, [settled('swap-1', 'filled')])]);

    await makeScanner(node, notifier, 0, { logger }).start();

    expect(notifier.notifications).toHaveLength(0);
    expect(logger.warns.some((w) => w.includes('cannot correlate'))).toBe(true);
  });

  test('a scanner starting mid-operation cannot correlate an earlier swap', async () => {
    const notifier = new CapturingNotifier();
    const logger = makeLogger();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 2, { logger }).start();

    expect(notifier.notifications).toHaveLength(0);
    expect(logger.warns.some((w) => w.includes('cannot correlate'))).toBe(true);
  });
});

// ── failure & cancellation ───────────────────────────────────────────

describe('lock failure', () => {
  test('emits a lock_failed notification when the vault cannot lock funds', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [lockFailed('swap-1', 'insufficient liquidity')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    const n = notifier.notifications[0];
    expect(n).toMatchObject({ swapId: 'swap-1', outcome: 'lock_failed' });
    if (n.outcome === 'lock_failed') {
      expect(n.lockFailed.reason).toBe('insufficient liquidity');
    }
    expect(n).not.toHaveProperty('settled');
  });

  test('a settle arriving after a lock failure is ignored', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [lockFailed('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('lock_failed');
  });
});

describe('cancellation', () => {
  test('emits a cancelled notification when cancelled before funds are locked', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [cancelled('swap-1', 'user')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    const n = notifier.notifications[0];
    expect(n).toMatchObject({ swapId: 'swap-1', outcome: 'cancelled' });
    if (n.outcome === 'cancelled') {
      expect(n.cancelled.cancelledBy).toBe('user');
      expect(n.fundsLocked).toBeUndefined();
    }
  });

  test('emits a cancelled notification carrying the lock when cancelled after locking', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [cancelled('swap-1', 'protocol')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    const n = notifier.notifications[0];
    expect(n.outcome).toBe('cancelled');
    if (n.outcome === 'cancelled') {
      expect(n.cancelled.cancelledBy).toBe('protocol');
      expect(n.fundsLocked).toMatchObject({ blockNumber: 2 });
    }
  });

  test('a settle arriving after a cancellation is ignored', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [cancelled('swap-1', 'user')]),
      blk(4, [settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('cancelled');
  });
});

describe('terminal events: shared guarantees', () => {
  test('a terminal event without a prior request cannot be correlated', async () => {
    const notifier = new CapturingNotifier();
    const logger = makeLogger();
    const node = new SimulatedNode([blk(1, [cancelled('swap-1', 'user')])]);

    await makeScanner(node, notifier, 0, { logger }).start();

    expect(notifier.notifications).toHaveLength(0);
    expect(logger.warns.some((w) => w.includes('cannot correlate'))).toBe(true);
  });

  test('a restarted scanner does not re-emit a lock_failed notification', async () => {
    const store = new InMemorySwapStateStore();
    const node = new SimulatedNode([blk(1, [requested('swap-1')]), blk(2, [lockFailed('swap-1')])]);

    const first = new CapturingNotifier();
    await makeScanner(node, first, 0, { store }).start();
    expect(first.notifications).toHaveLength(1);

    const second = new CapturingNotifier();
    await makeScanner(node, second, 0, { store }).start();
    expect(second.notifications).toHaveLength(0);
  });

  test('a reorg that replaces a cancellation with a settlement yields the canonical outcome', async () => {
    const notifier = new CapturingNotifier();
    const node = new SwitchableNode(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xA2', '0xA1'),
        blk(3, [cancelled('swap-1', 'user')], '0xA3', '0xA2'),
      ],
      3,
    );
    const scanner = makeScanner(node, notifier, 0, { confirmations: 1 });

    await scanner.start();
    expect(notifier.notifications).toHaveLength(0);

    node.setChain(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xB2', '0xA1'),
        blk(3, [settled('swap-1', 'filled')], '0xB3', '0xB2'),
        blk(4, [], '0xB4', '0xB3'),
      ],
      4,
    );

    await scanner.start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('filled');
  });
});

// ── Restart-durable reorg ───────────────────────────────────────────

describe('restart-durable reorg', () => {
  test('a fresh scanner instance sharing the store still detects a reorg across the boundary', async () => {
    const store = new InMemorySwapStateStore();
    const logger = makeLogger();

    const node = new SwitchableNode(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xA2', '0xA1'),
      ],
      2,
    );

    // Suggestions: First process drains blocks 1-2 and persists their hashes, then "crashes".
    await makeScanner(node, new CapturingNotifier(), 0, { store }).start();

    node.setChain(
      [
        blk(1, [requested('swap-1')], '0xA1', '0xA0'),
        blk(2, [locked('swap-1')], '0xB2', '0xA1'),
        blk(3, [settled('swap-1', 'filled')], '0xB3', '0xB2'),
      ],
      3,
    );

    const notifier = new CapturingNotifier();
    await makeScanner(node, notifier, 0, { store, logger }).start();

    expect(logger.warns.some((w) => w.includes('reorg detected'))).toBe(true);
    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].swapId).toBe('swap-1');
  });
});

// ── Same-block settlement precedence ────────────────────────────────

describe('same-block terminal precedence', () => {
  test('settlement outranks a cancellation that lands in the same block', async () => {
    const notifier = new CapturingNotifier();
    const node = new SimulatedNode([
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      // Suggestions: Cancel listed before settle, yet settlement must win.
      blk(3, [cancelled('swap-1', 'user'), settled('swap-1', 'filled')]),
    ]);

    await makeScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('filled');
  });
});

// ── Parallel-instance safety ────────────────────────────────────────

describe('parallel-instance safety', () => {
  test('the atomic reservation lets only one caller win', async () => {
    const store = new InMemorySwapStateStore();

    const first = await store.markNotifiedIfAbsent('swap-1');
    const second = await store.markNotifiedIfAbsent('swap-1');

    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  test('a second scanner sharing the store does not re-emit a completed swap', async () => {
    const store = new InMemorySwapStateStore();
    const chain = [
      blk(1, [requested('swap-1')]),
      blk(2, [locked('swap-1')]),
      blk(3, [settled('swap-1', 'filled')]),
    ];

    const a = new CapturingNotifier();
    const b = new CapturingNotifier();
    await makeScanner(new SimulatedNode(chain), a, 0, { store }).start();
    await makeScanner(new SimulatedNode(chain), b, 0, { store }).start();

    expect(a.notifications).toHaveLength(1);
    expect(b.notifications).toHaveLength(0);
  });
});

// ── Continuous polling loop  ─────────────────────────────────────────

describe('continuous polling', () => {
  test('poll() keeps draining as the chain grows, until stop()', async () => {
    const notifier = new CapturingNotifier();
    const node = new SwitchableNode([blk(1, [requested('swap-1')]), blk(2, [locked('swap-1')])], 2);
    const scanner = makeScanner(node, notifier, 0, { pollIntervalMs: 0 });

    const loop = scanner.poll();

    // Suggestions: Let a few passes run, then advance the chain to completion.
    await new Promise((r) => setTimeout(r, 5));
    node.setChain(
      [blk(1, [requested('swap-1')]), blk(2, [locked('swap-1')]), blk(3, [settled('swap-1', 'filled')])],
      3,
    );
    await new Promise((r) => setTimeout(r, 5));

    scanner.stop();
    await loop;

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].swapId).toBe('swap-1');
  });
});
