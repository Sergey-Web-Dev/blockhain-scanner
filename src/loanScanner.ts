import { IBlockchainNode, RawLog } from './types';
import { DEFAULT_RETRY_OPTIONS, RetryOptions, withRetry } from './retry';
import { ILoanNotifier, LoanEvent, LoanNotification } from './loanTypes';
import { InMemoryLoanStateStore, LoanState, LoanStateStore } from './loanStateStore';

const DEFAULT_LOAN_CONTRACT = '0xVaultSwap';

// finality: never emit a default at the unstable tip
export const DEFAULT_CONFIRMATIONS = 12;

// live monitor: catch-up cadence between passes
export const DEFAULT_POLL_INTERVAL_MS = 1000;

export interface LoanScannerOptions {
  confirmations?: number;
  store?: LoanStateStore;
  retry?: RetryOptions;
  reorgWindow?: number;
  pollIntervalMs?: number;
  contractAddress?: string;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

function parseLoanLog(log: RawLog, blockNumber: number, contract: string): LoanEvent | null {
  if (log.address !== contract) return null;

  const txHash = String(log.args['txHash'] ?? '');

  switch (log.event) {
    case 'LoanRequested':
      return {
        type: 'LoanRequested',
        loanId: String(log.args['loanId']),
        borrower: String(log.args['borrower']),
        amount: String(log.args['amount']),
        dueBlock: Number(log.args['dueBlock']),
        blockNumber,
        txHash,
      };
    case 'LoanRepaid':
      return {
        type: 'LoanRepaid',
        loanId: String(log.args['loanId']),
        borrower: String(log.args['borrower']),
        amountRepaid: String(log.args['amountRepaid']),
        blockNumber,
        txHash,
      };
    default:
      return null;
  }
}

export class LoanScanner {
  private readonly node: IBlockchainNode;
  private readonly notifier: ILoanNotifier;
  private readonly store: LoanStateStore;
  private readonly retry: RetryOptions;
  private readonly confirmations: number;
  private readonly reorgWindow: number;
  private readonly pollIntervalMs: number;
  private readonly contract: string;
  private readonly logger: Pick<Console, 'log' | 'warn' | 'error'>;

  private readonly startBlock: number;
  private lastProcessedBlock: number;
  private running = false;

  constructor(node: IBlockchainNode, notifier: ILoanNotifier, startBlock = 0, options: LoanScannerOptions = {}) {
    this.node = node;
    this.notifier = notifier;
    this.store = options.store ?? new InMemoryLoanStateStore();
    this.retry = options.retry ?? DEFAULT_RETRY_OPTIONS;
    this.confirmations = Math.max(0, options.confirmations ?? DEFAULT_CONFIRMATIONS);
    this.reorgWindow = Math.max(1, options.reorgWindow ?? 64);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.contract = options.contractAddress ?? DEFAULT_LOAN_CONTRACT;
    this.logger = options.logger ?? console;
    this.startBlock = startBlock;
    this.lastProcessedBlock = startBlock;
  }

  async start(): Promise<void> {
    await this.runOnce();
  }

  // live monitor: repeated catch-up passes until stop()
  async poll(intervalMs = this.pollIntervalMs): Promise<void> {
    this.running = true;
    while (this.running) {
      await this.runOnce();
      if (!this.running) break;
      // macrotask yield: lets timers/IO progress even at a 0ms interval
      await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  stop(): void {
    this.running = false;
  }

  private async runOnce(): Promise<void> {
    const checkpoint = await this.store.getCheckpoint();
    if (checkpoint !== undefined) {
      this.lastProcessedBlock = Math.max(this.lastProcessedBlock, checkpoint);
    }

    // at-least-once: drain anything a prior crash left undelivered
    await this.flushOutbox();

    const latest = await withRetry(() => this.node.getLatestBlockNumber(), this.retry);
    const safeTip = latest - this.confirmations;

    this.logger.log(
      `LoanScanner: resuming after block ${this.lastProcessedBlock}, latest=${latest}, ` +
        `confirmations=${this.confirmations}, safeTip=${safeTip}`,
    );

    let blockNumber = this.lastProcessedBlock + 1;
    while (blockNumber <= safeTip) {
      const block = await withRetry(() => this.node.getBlock(blockNumber), this.retry);

      // CRITICAL-1 parity: defaults are reorg-sensitive, same durability as swaps
      const forkPoint = await this.detectReorg(blockNumber, block.parentHash);
      if (forkPoint !== null) {
        await this.rollbackTo(forkPoint);
        blockNumber = forkPoint + 1;
        continue;
      }

      const applied: LoanEvent[] = [];
      for (const log of block.logs) {
        const event = parseLoanLog(log, blockNumber, this.contract);
        if (event) {
          await this.applyEvent(event);
          applied.push(event);
        }
      }

      // restart-safe reorg journal + bounded window
      await this.store.recordBlock(blockNumber, block.hash, applied);
      await this.store.pruneBlocksBelow(blockNumber - this.reorgWindow);

      await this.checkDefaults(blockNumber);

      this.lastProcessedBlock = blockNumber;
      await this.store.setCheckpoint(blockNumber);
      blockNumber++;
    }
  }

  // ── Reorg handling ────────────────────────────────────────────────────────

  // restart-safe: parent hashes live in the store
  private async detectReorg(blockNumber: number, parentHash: string): Promise<number | null> {
    const expectedParent = await this.store.getBlockHash(blockNumber - 1);
    if (expectedParent === undefined || expectedParent === parentHash) {
      return null;
    }

    let fork = blockNumber - 2;
    while (fork > this.lastProcessedBlock - this.reorgWindow && (await this.store.getBlockHash(fork)) !== undefined) {
      fork--;
    }
    return Math.max(fork, this.startBlock);
  }

  private async rollbackTo(forkPoint: number): Promise<void> {
    this.logger.warn(`LoanScanner: reorg detected, rolling back to block ${forkPoint}`);

    for (let b = this.lastProcessedBlock; b > forkPoint; b--) {
      const applied = await this.store.getApplied(b);
      for (let i = applied.length - 1; i >= 0; i--) {
        await this.undoEvent(applied[i]);
      }
      await this.store.deleteBlock(b);
    }

    this.lastProcessedBlock = forkPoint;
    await this.store.setCheckpoint(forkPoint);
  }

  private async undoEvent(event: LoanEvent): Promise<void> {
    const state = await this.store.getPending(event.loanId);
    if (!state) {
      if (await this.store.hasNotified(event.loanId)) {
        this.logger.error(
          `LoanScanner: reorg invalidated an already-emitted notification for loan ${event.loanId}`,
        );
      }
      return;
    }

    if (event.type === 'LoanRequested') delete state.requested;
    else delete state.repaid;

    if (!state.requested && !state.repaid) {
      await this.store.deletePending(event.loanId);
    } else {
      await this.store.setPending(event.loanId, state);
    }
  }

  // ── Event processing ─────────────────────────────────────────────────────

  private async applyEvent(event: LoanEvent): Promise<void> {
    if (await this.store.hasNotified(event.loanId)) return;

    const state: LoanState = (await this.store.getPending(event.loanId)) ?? {};

    if (event.type === 'LoanRequested') {
      if (state.requested) {
        this.logger.warn(`LoanScanner: duplicate LoanRequested for ${event.loanId}, ignoring`);
        return;
      }
      state.requested = event;
      await this.store.setPending(event.loanId, state);
      return;
    }

    if (state.repaid) {
      this.logger.warn(`LoanScanner: duplicate LoanRepaid for ${event.loanId}, ignoring`);
      return;
    }
    state.repaid = event;
    await this.store.setPending(event.loanId, state);

    if (!state.requested) {
      this.logger.warn(
        `LoanScanner: loan ${event.loanId} repaid but LoanRequested was never seen — cannot correlate, skipping`,
      );
      return;
    }

    if (event.blockNumber < state.requested.dueBlock) {
      await this.emit({ loanId: event.loanId, outcome: 'repaid', requested: state.requested, repaid: event });
    }
  }

  private async checkDefaults(blockNumber: number): Promise<void> {
    for (const { loanId, state } of await this.store.listPending()) {
      if (!state.requested) continue;
      if (await this.store.hasNotified(loanId)) continue;

      const repaidInTime = !!state.repaid && state.repaid.blockNumber < state.requested.dueBlock;
      if (repaidInTime) continue;

      if (state.requested.dueBlock <= blockNumber) {
        await this.emit({ loanId, outcome: 'defaulted', requested: state.requested });
      }
    }
  }

  private async emit(notification: LoanNotification): Promise<void> {
    // parallel-safe: atomic reserve closes the check-then-set race
    const reserved = await this.store.markNotifiedIfAbsent(notification.loanId);
    if (!reserved) return;

    // at-least-once: durably enqueue before attempting delivery
    await this.store.enqueueOutbox(notification.loanId, notification);
    await this.store.deletePending(notification.loanId);
    await this.flushOutbox();
  }

  // at-least-once: deliver from the outbox, retry failures next pass
  private async flushOutbox(): Promise<void> {
    for (const { loanId, notification } of await this.store.listOutbox()) {
      try {
        await this.notifier.notify(notification);
        await this.store.markDelivered(loanId);
      } catch (error) {
        this.logger.error(
          `LoanScanner: delivery failed for loan ${loanId}, will retry next pass: ${String(error)}`,
        );
      }
    }
  }
}
