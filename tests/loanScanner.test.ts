import { LoanScanner, LoanScannerOptions } from '../src/loanScanner';
import { InMemoryLoanStateStore } from '../src/loanStateStore';
import { ILoanNotifier, LoanNotification } from '../src/loanTypes';
import { Block, IBlockchainNode, RawLog } from '../src/types';

// Production defaults confirmations to a safe non-zero value
function makeLoanScanner(
  node: IBlockchainNode,
  notifier: ILoanNotifier,
  startBlock = 0,
  options: LoanScannerOptions = {},
): LoanScanner {
  return new LoanScanner(node, notifier, startBlock, { confirmations: 0, ...options });
}

// ── Test helpers ──────────────────────────────────────────────────────────────

class CapturingLoanNotifier implements ILoanNotifier {
  public notifications: LoanNotification[] = [];
  async notify(n: LoanNotification): Promise<void> {
    this.notifications.push(n);
  }
}

function makeLogger() {
  const warns: string[] = [];
  const errors: string[] = [];
  return {
    warns,
    errors,
    log: () => {},
    warn: (...a: unknown[]) => warns.push(a.join(' ')),
    error: (...a: unknown[]) => errors.push(a.join(' ')),
  };
}

const VAULT = '0xVaultSwap';

function loanRequested(loanId: string, dueBlock: number, over: Record<string, string | number> = {}): RawLog {
  return {
    address: VAULT,
    event: 'LoanRequested',
    args: { loanId, borrower: '0xBob', amount: '1000', dueBlock, txHash: `0xlreq_${loanId}`, ...over },
  };
}

function loanRepaid(loanId: string, over: Record<string, string | number> = {}): RawLog {
  return {
    address: VAULT,
    event: 'LoanRepaid',
    args: { loanId, borrower: '0xBob', amountRepaid: '1000', txHash: `0xlrepaid_${loanId}`, ...over },
  };
}

function blk(number: number, logs: RawLog[]): Block {
  return { number, hash: `0xh${number}`, parentHash: `0xh${number - 1}`, logs };
}

class GrowingNode implements IBlockchainNode {
  private blocks: Map<number, Block>;
  constructor(blocks: Block[], private latest: number) {
    this.blocks = new Map(blocks.map((b) => [b.number, b]));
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

// ── Repaid path ──────────────────────────────────────────────────────────────

describe('loan repayment', () => {
  test('emits repaid when LoanRepaid is seen before dueBlock', async () => {
    const notifier = new CapturingLoanNotifier();
    const node = new GrowingNode([blk(1, [loanRequested('loan-1', 5)]), blk(2, [loanRepaid('loan-1')])], 2);

    await makeLoanScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    const n = notifier.notifications[0];
    expect(n).toMatchObject({ loanId: 'loan-1', outcome: 'repaid' });
    if (n.outcome === 'repaid') {
      expect(n.repaid.amountRepaid).toBe('1000');
      expect(n.requested.dueBlock).toBe(5);
    }
  });

  test('correlates by loanId across interleaved loans', async () => {
    const notifier = new CapturingLoanNotifier();
    const node = new GrowingNode(
      [
        blk(1, [loanRequested('A', 10), loanRequested('B', 3)]),
        blk(2, [loanRepaid('A')]),
        blk(3, []),
      ],
      3,
    );

    await makeLoanScanner(node, notifier, 0).start();

    const byId = Object.fromEntries(notifier.notifications.map((n) => [n.loanId, n.outcome]));
    expect(byId).toEqual({ A: 'repaid', B: 'defaulted' });
  });
});

// ── Defaulted path ───────────────────────────────────────────────────────────

describe('loan default', () => {
  test('emits defaulted when dueBlock is reached with no repayment', async () => {
    const notifier = new CapturingLoanNotifier();
    const node = new GrowingNode([blk(1, [loanRequested('loan-1', 3)]), blk(2, []), blk(3, [])], 3);

    await makeLoanScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0]).toMatchObject({ loanId: 'loan-1', outcome: 'defaulted' });
  });

  test('does not default until the chain actually reaches dueBlock', async () => {
    const notifier = new CapturingLoanNotifier();
    const node = new GrowingNode(
      [blk(1, [loanRequested('loan-1', 4)]), blk(2, []), blk(3, []), blk(4, [])],
      2,
    );
    const scanner = makeLoanScanner(node, notifier, 0);

    await scanner.start();
    expect(notifier.notifications).toHaveLength(0);

    node.setLatest(4);
    await scanner.start();
    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('defaulted');
  });

  test('a repayment in the dueBlock itself is too late — defaults', async () => {
    const notifier = new CapturingLoanNotifier();
    const node = new GrowingNode(
      [blk(1, [loanRequested('loan-1', 3)]), blk(2, []), blk(3, [loanRepaid('loan-1')])],
      3,
    );

    await makeLoanScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('defaulted');
  });

  test('a repayment after the deadline does not override the default', async () => {
    const notifier = new CapturingLoanNotifier();
    const node = new GrowingNode(
      [blk(1, [loanRequested('loan-1', 3)]), blk(2, []), blk(3, []), blk(4, [loanRepaid('loan-1')])],
      4,
    );

    await makeLoanScanner(node, notifier, 0).start();

    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('defaulted');
  });
});

// ── Shared guarantees ────────────────────────────────────────────────────────

describe('loan scanner guarantees', () => {
  test('does not emit before the deadline block is finalised by confirmations', async () => {
    const notifier = new CapturingLoanNotifier();
    const node = new GrowingNode([blk(1, [loanRequested('loan-1', 3)]), blk(2, []), blk(3, [])], 3);

    await makeLoanScanner(node, notifier, 0, { confirmations: 1 }).start();

    expect(notifier.notifications).toHaveLength(0);
  });

  test('a restarted scanner sharing the store does not re-emit', async () => {
    const store = new InMemoryLoanStateStore();
    const node = new GrowingNode([blk(1, [loanRequested('loan-1', 5)]), blk(2, [loanRepaid('loan-1')])], 2);

    const first = new CapturingLoanNotifier();
    await makeLoanScanner(node, first, 0, { store }).start();
    expect(first.notifications).toHaveLength(1);

    const second = new CapturingLoanNotifier();
    await makeLoanScanner(node, second, 0, { store }).start();
    expect(second.notifications).toHaveLength(0);
  });

  test('a repayment without a prior request cannot be correlated', async () => {
    const notifier = new CapturingLoanNotifier();
    const logger = makeLogger();
    const node = new GrowingNode([blk(1, [loanRepaid('loan-1')])], 1);

    await makeLoanScanner(node, notifier, 0, { logger }).start();

    expect(notifier.notifications).toHaveLength(0);
    expect(logger.warns.some((w) => w.includes('cannot correlate'))).toBe(true);
  });
});

// ── Reorg handling ───────────────────────────────────────────────

function hblk(number: number, logs: RawLog[], hash: string, parentHash: string): Block {
  return { number, hash, parentHash, logs };
}

class LoanSwitchableNode implements IBlockchainNode {
  private blocks: Map<number, Block>;
  constructor(blocks: Block[], private latest: number) {
    this.blocks = new Map(blocks.map((b) => [b.number, b]));
  }
  setChain(blocks: Block[], latest: number): void {
    this.blocks = new Map(blocks.map((b) => [b.number, b]));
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

class ThrowingLoanNotifier implements ILoanNotifier {
  async notify(): Promise<void> {
    throw new Error('delivery failed');
  }
}

describe('loan reorg handling', () => {
  test('detects a reorg, rolls back, and recovers the canonical repayment', async () => {
    const notifier = new CapturingLoanNotifier();
    const logger = makeLogger();

    const node = new LoanSwitchableNode(
      [
        hblk(1, [loanRequested('loan-1', 5)], '0xA1', '0xA0'),
        hblk(2, [], '0xA2', '0xA1'),
        hblk(3, [], '0xA3', '0xA2'),
      ],
      3,
    );
    const scanner = makeLoanScanner(node, notifier, 0, { logger });

    await scanner.start();
    expect(notifier.notifications).toHaveLength(0);

    // Suggestion: Canonical chain forks at block 2 and now carries the repayment.
    node.setChain(
      [
        hblk(1, [loanRequested('loan-1', 5)], '0xA1', '0xA0'),
        hblk(2, [loanRepaid('loan-1')], '0xB2', '0xA1'),
        hblk(3, [], '0xB3', '0xB2'),
        hblk(4, [], '0xB4', '0xB3'),
      ],
      4,
    );

    await scanner.start();

    expect(logger.warns.some((w) => w.includes('reorg detected'))).toBe(true);
    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('repaid');
  });

  test('a fresh instance sharing the store detects a reorg across the restart boundary', async () => {
    const store = new InMemoryLoanStateStore();
    const logger = makeLogger();

    const node = new LoanSwitchableNode(
      [hblk(1, [loanRequested('loan-1', 5)], '0xA1', '0xA0'), hblk(2, [], '0xA2', '0xA1')],
      2,
    );
    await makeLoanScanner(node, new CapturingLoanNotifier(), 0, { store }).start();

    node.setChain(
      [
        hblk(1, [loanRequested('loan-1', 5)], '0xA1', '0xA0'),
        hblk(2, [loanRepaid('loan-1')], '0xB2', '0xA1'),
        hblk(3, [], '0xB3', '0xB2'),
      ],
      3,
    );

    const notifier = new CapturingLoanNotifier();
    await makeLoanScanner(node, notifier, 0, { store, logger }).start();

    expect(logger.warns.some((w) => w.includes('reorg detected'))).toBe(true);
    expect(notifier.notifications).toHaveLength(1);
    expect(notifier.notifications[0].outcome).toBe('repaid');
  });
});

// ── At-least-once delivery ──────────────────────────────────────────

describe('loan delivery durability', () => {
  test('redelivers a defaulted notification from the outbox after a notifier outage', async () => {
    const store = new InMemoryLoanStateStore();
    const logger = makeLogger();
    const node = new GrowingNode([blk(1, [loanRequested('loan-1', 3)]), blk(2, []), blk(3, [])], 3);

    await makeLoanScanner(node, new ThrowingLoanNotifier(), 0, { store, logger }).start();
    expect(logger.errors.some((e) => e.includes('loan-1') && e.includes('retry'))).toBe(true);

    const recovered = new CapturingLoanNotifier();
    await makeLoanScanner(node, recovered, 0, { store }).start();
    expect(recovered.notifications).toHaveLength(1);
    expect(recovered.notifications[0].outcome).toBe('defaulted');
  });
});
