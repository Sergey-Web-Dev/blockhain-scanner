import { IBlockchainNode, INotifier, RawLog, SwapEvent, SwapNotification } from './types';
import { InMemorySwapStateStore, SwapState, SwapStateStore } from './stateStore';
import { DEFAULT_RETRY_OPTIONS, RetryOptions, withRetry } from './retry';

// Contract address the scanner listens to.
const VAULT_SWAP_CONTRACT = '0xVaultSwap';

// finality: never emit at the unstable tip
export const DEFAULT_CONFIRMATIONS = 12;

// live monitor: catch-up cadence between passes
export const DEFAULT_POLL_INTERVAL_MS = 1000;

// same-block: settlement outranks other terminals
const APPLY_RANK: Record<SwapEvent['type'], number> = {
  SwapRequested: 0,
  FundsLocked: 1,
  SwapSettled: 2,
  FundsLockFailed: 3,
  SwapCancelled: 3,
};

export interface ScannerOptions {
  confirmations?: number;

  store?: SwapStateStore;

  retry?: RetryOptions;

  reorgWindow?: number;

  pollIntervalMs?: number;

  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

// ── Event parsing ─────────────────────────────────────────────────────────────

function parseLog(log: RawLog, blockNumber: number): SwapEvent | null {
  if (log.address !== VAULT_SWAP_CONTRACT) return null;

  const txHash = String(log.args['txHash'] ?? '');

  switch (log.event) {
    case 'SwapRequested':
      return {
        type: 'SwapRequested',
        swapId: String(log.args['swapId']),
        user: String(log.args['user']),
        tokenIn: String(log.args['tokenIn']),
        tokenOut: String(log.args['tokenOut']),
        amountIn: String(log.args['amountIn']),
        blockNumber,
        txHash,
      };
    case 'FundsLocked':
      return {
        type: 'FundsLocked',
        swapId: String(log.args['swapId']),
        vault: String(log.args['vault']),
        amountIn: String(log.args['amountIn']),
        blockNumber,
        txHash,
      };
    case 'SwapSettled':
      return {
        type: 'SwapSettled',
        swapId: String(log.args['swapId']),
        amountOut: String(log.args['amountOut']),
        status: log.args['status'] === 'expired' ? 'expired' : 'filled',
        blockNumber,
        txHash,
      };
    case 'FundsLockFailed':
      return {
        type: 'FundsLockFailed',
        swapId: String(log.args['swapId']),
        vault: String(log.args['vault']),
        reason: String(log.args['reason'] ?? ''),
        blockNumber,
        txHash,
      };
    case 'SwapCancelled':
      return {
        type: 'SwapCancelled',
        swapId: String(log.args['swapId']),
        cancelledBy: log.args['cancelledBy'] === 'protocol' ? 'protocol' : 'user',
        reason: String(log.args['reason'] ?? ''),
        blockNumber,
        txHash,
      };
    default:
      return null;
  }
}

// ── Scanner ───────────────────────────────────────────────────────────────────

export class VaultSwapScanner {
  private readonly node: IBlockchainNode;
  private readonly notifier: INotifier;
  private readonly store: SwapStateStore;
  private readonly retry: RetryOptions;
  private readonly confirmations: number;
  private readonly reorgWindow: number;
  private readonly pollIntervalMs: number;
  private readonly logger: Pick<Console, 'log' | 'warn' | 'error'>;

  private readonly startBlock: number;
  private lastProcessedBlock: number;
  private running = false;

  constructor(node: IBlockchainNode, notifier: INotifier, startBlock = 0, options: ScannerOptions = {}) {
    this.node = node;
    this.notifier = notifier;
    this.store = options.store ?? new InMemorySwapStateStore();
    this.retry = options.retry ?? DEFAULT_RETRY_OPTIONS;
    this.confirmations = Math.max(0, options.confirmations ?? DEFAULT_CONFIRMATIONS);
    this.reorgWindow = Math.max(1, options.reorgWindow ?? 64);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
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
      `Scanner: resuming after block ${this.lastProcessedBlock}, latest=${latest}, ` +
        `confirmations=${this.confirmations}, safeTip=${safeTip}`,
    );

    let blockNumber = this.lastProcessedBlock + 1;
    while (blockNumber <= safeTip) {
      const block = await withRetry(() => this.node.getBlock(blockNumber), this.retry);

      const forkPoint = await this.detectReorg(blockNumber, block.parentHash);
      if (forkPoint !== null) {
        await this.rollbackTo(forkPoint);
        blockNumber = forkPoint + 1;
        continue;
      }

      await this.processBlock(blockNumber, block.hash, block.logs);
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
    this.logger.warn(`Scanner: reorg detected, rolling back to block ${forkPoint}`);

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

  private async undoEvent(event: SwapEvent): Promise<void> {
    const state = await this.store.getPending(event.swapId);
    if (!state) {
      if (await this.store.hasNotified(event.swapId)) {
        this.logger.error(
          `Scanner: reorg invalidated an already-emitted notification for swap ${event.swapId}`,
        );
      }
      return;
    }

    if (event.type === 'SwapRequested') delete state.requested;
    else if (event.type === 'FundsLocked') delete state.fundsLocked;
    else if (event.type === 'SwapSettled') delete state.settled;
    else if (event.type === 'FundsLockFailed') delete state.lockFailed;
    else if (event.type === 'SwapCancelled') delete state.cancelled;

    if (!state.requested && !state.fundsLocked && !state.settled && !state.lockFailed && !state.cancelled) {
      await this.store.deletePending(event.swapId);
    } else {
      await this.store.setPending(event.swapId, state);
    }
  }

  // ── Block / event processing ────────────────────────────────────────────────

  private async processBlock(blockNumber: number, hash: string, logs: RawLog[]): Promise<void> {
    const parsed = logs
      .map((log) => parseLog(log, blockNumber))
      .filter((event): event is SwapEvent => event !== null);

    // tie-break: settlement outranks same-block terminals
    parsed.sort((a, b) => APPLY_RANK[a.type] - APPLY_RANK[b.type]);

    const applied: SwapEvent[] = [];
    for (const event of parsed) {
      await this.applyEvent(event);
      applied.push(event);
    }

    // restart-safe reorg journal + bounded window
    await this.store.recordBlock(blockNumber, hash, applied);
    await this.store.pruneBlocksBelow(blockNumber - this.reorgWindow);
  }

  private async applyEvent(event: SwapEvent): Promise<void> {
    if (await this.store.hasNotified(event.swapId)) return;

    const state: SwapState = (await this.store.getPending(event.swapId)) ?? {};

    switch (event.type) {
      case 'SwapRequested':
        if (state.requested) {
          this.logger.warn(`Scanner: duplicate SwapRequested for ${event.swapId}, ignoring`);
          return;
        }
        state.requested = event;
        break;
      case 'FundsLocked':
        if (state.fundsLocked) {
          this.logger.warn(`Scanner: duplicate FundsLocked for ${event.swapId}, ignoring`);
          return;
        }
        state.fundsLocked = event;
        break;
      case 'SwapSettled':
        if (state.settled) {
          this.logger.warn(`Scanner: duplicate SwapSettled for ${event.swapId}, ignoring`);
          return;
        }
        state.settled = event;
        break;
      case 'FundsLockFailed':
        if (state.lockFailed) {
          this.logger.warn(`Scanner: duplicate FundsLockFailed for ${event.swapId}, ignoring`);
          return;
        }
        state.lockFailed = event;
        break;
      case 'SwapCancelled':
        if (state.cancelled) {
          this.logger.warn(`Scanner: duplicate SwapCancelled for ${event.swapId}, ignoring`);
          return;
        }
        state.cancelled = event;
        break;
    }

    await this.store.setPending(event.swapId, state);
    await this.completeSwapIfReady(event.swapId, state);
  }

  private async completeSwapIfReady(swapId: string, state: SwapState): Promise<void> {
    const terminal = state.settled ?? state.lockFailed ?? state.cancelled;
    if (!terminal) return;

    if (!state.requested) {
      this.logger.warn(
        `Scanner: swap ${swapId} reached ${terminal.type} but SwapRequested was never seen ` +
          '— cannot correlate, skipping notification',
      );
      return;
    }

    if (state.settled && !state.fundsLocked) {
      this.logger.warn(
        `Scanner: swap ${swapId} settled but FundsLocked was never seen — cannot correlate, skipping`,
      );
      return;
    }

    const notification = this.buildNotification(swapId, state);

    // parallel-safe: atomic reserve closes the check-then-set race
    const reserved = await this.store.markNotifiedIfAbsent(swapId);
    if (!reserved) return;

    // at-least-once: durably enqueue before attempting delivery
    await this.store.enqueueOutbox(swapId, notification);
    await this.store.deletePending(swapId);
    await this.flushOutbox();
  }

  // at-least-once: deliver from the outbox, retry failures next pass
  private async flushOutbox(): Promise<void> {
    for (const { swapId, notification } of await this.store.listOutbox()) {
      try {
        await this.notifier.notify(notification);
        await this.store.markDelivered(swapId);
      } catch (error) {
        this.logger.error(
          `Scanner: delivery failed for swap ${swapId}, will retry next pass: ${String(error)}`,
        );
      }
    }
  }

  private buildNotification(swapId: string, state: SwapState): SwapNotification {
    const requested = state.requested!;

    if (state.settled) {
      return {
        swapId,
        outcome: state.settled.status,
        requested,
        fundsLocked: state.fundsLocked!,
        settled: state.settled,
      };
    }
    if (state.lockFailed) {
      return { swapId, outcome: 'lock_failed', requested, lockFailed: state.lockFailed };
    }
    return {
      swapId,
      outcome: 'cancelled',
      requested,
      fundsLocked: state.fundsLocked,
      cancelled: state.cancelled!,
    };
  }
}
