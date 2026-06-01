import { IBlockchainNode, INotifier, RawLog, SwapEvent, SwapNotification } from './types';
import { InMemorySwapStateStore, SwapState, SwapStateStore } from './stateStore';
import { DEFAULT_RETRY_OPTIONS, RetryOptions, withRetry } from './retry';

// Contract address the scanner listens to.
const VAULT_SWAP_CONTRACT = '0xVaultSwap';

export interface ScannerOptions {
  confirmations?: number;

  store?: SwapStateStore;

  retry?: RetryOptions;

  reorgWindow?: number;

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
  private readonly logger: Pick<Console, 'log' | 'warn' | 'error'>;

  private readonly startBlock: number;
  private lastProcessedBlock: number;

  private recentHashes = new Map<number, string>();
  private appliedByBlock = new Map<number, SwapEvent[]>();

  constructor(node: IBlockchainNode, notifier: INotifier, startBlock = 0, options: ScannerOptions = {}) {
    this.node = node;
    this.notifier = notifier;
    this.store = options.store ?? new InMemorySwapStateStore();
    this.retry = options.retry ?? DEFAULT_RETRY_OPTIONS;
    this.confirmations = Math.max(0, options.confirmations ?? 0);
    this.reorgWindow = Math.max(1, options.reorgWindow ?? 64);
    this.logger = options.logger ?? console;
    this.startBlock = startBlock;
    this.lastProcessedBlock = startBlock;
  }

  async start(): Promise<void> {
    const checkpoint = await this.store.getCheckpoint();
    if (checkpoint !== undefined) {
      this.lastProcessedBlock = Math.max(this.lastProcessedBlock, checkpoint);
    }

    const latest = await withRetry(() => this.node.getLatestBlockNumber(), this.retry);
    const safeTip = latest - this.confirmations;

    this.logger.log(
      `Scanner: resuming after block ${this.lastProcessedBlock}, latest=${latest}, ` +
        `confirmations=${this.confirmations}, safeTip=${safeTip}`,
    );

    let blockNumber = this.lastProcessedBlock + 1;
    while (blockNumber <= safeTip) {
      const block = await withRetry(() => this.node.getBlock(blockNumber), this.retry);

      const forkPoint = this.detectReorg(blockNumber, block.parentHash);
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

  private detectReorg(blockNumber: number, parentHash: string): number | null {
    const expectedParent = this.recentHashes.get(blockNumber - 1);
    if (expectedParent === undefined || expectedParent === parentHash) {
      return null;
    }

    let fork = blockNumber - 2;
    while (fork > this.lastProcessedBlock - this.reorgWindow && this.recentHashes.has(fork)) {
      fork--;
    }
    return Math.max(fork, this.startBlock);
  }

  private async rollbackTo(forkPoint: number): Promise<void> {
    this.logger.warn(`Scanner: reorg detected, rolling back to block ${forkPoint}`);

    for (let b = this.lastProcessedBlock; b > forkPoint; b--) {
      const applied = this.appliedByBlock.get(b) ?? [];
      for (let i = applied.length - 1; i >= 0; i--) {
        await this.undoEvent(applied[i]);
      }
      this.appliedByBlock.delete(b);
      this.recentHashes.delete(b);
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
    this.recentHashes.set(blockNumber, hash);
    this.pruneWindow();

    const applied: SwapEvent[] = [];
    for (const log of logs) {
      const event = parseLog(log, blockNumber);
      if (!event) continue;
      await this.applyEvent(event);
      applied.push(event);
    }
    this.appliedByBlock.set(blockNumber, applied);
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

    if (await this.store.hasNotified(swapId)) return;
    await this.store.markNotified(swapId);

    try {
      await this.notifier.notify(notification);
    } catch (error) {
      this.logger.error(`Scanner: failed to deliver notification for swap ${swapId}: ${String(error)}`);
      throw error;
    }

    await this.store.deletePending(swapId);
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

  private pruneWindow(): void {
    const floor = this.lastProcessedBlock - this.reorgWindow;
    for (const blockNumber of this.recentHashes.keys()) {
      if (blockNumber < floor) {
        this.recentHashes.delete(blockNumber);
        this.appliedByBlock.delete(blockNumber);
      }
    }
  }
}
