import { IBlockchainNode, RawLog } from './types';
import { DEFAULT_RETRY_OPTIONS, RetryOptions, withRetry } from './retry';
import { ILoanNotifier, LoanEvent, LoanNotification } from './loanTypes';
import { InMemoryLoanStateStore, LoanState, LoanStateStore } from './loanStateStore';

const DEFAULT_LOAN_CONTRACT = '0xVaultSwap';

export interface LoanScannerOptions {
  confirmations?: number;
  store?: LoanStateStore;
  retry?: RetryOptions;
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
  private readonly contract: string;
  private readonly logger: Pick<Console, 'log' | 'warn' | 'error'>;

  private lastProcessedBlock: number;

  constructor(node: IBlockchainNode, notifier: ILoanNotifier, startBlock = 0, options: LoanScannerOptions = {}) {
    this.node = node;
    this.notifier = notifier;
    this.store = options.store ?? new InMemoryLoanStateStore();
    this.retry = options.retry ?? DEFAULT_RETRY_OPTIONS;
    this.confirmations = Math.max(0, options.confirmations ?? 0);
    this.contract = options.contractAddress ?? DEFAULT_LOAN_CONTRACT;
    this.logger = options.logger ?? console;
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
      `LoanScanner: resuming after block ${this.lastProcessedBlock}, latest=${latest}, safeTip=${safeTip}`,
    );

    for (let blockNumber = this.lastProcessedBlock + 1; blockNumber <= safeTip; blockNumber++) {
      const block = await withRetry(() => this.node.getBlock(blockNumber), this.retry);

      for (const log of block.logs) {
        const event = parseLoanLog(log, blockNumber, this.contract);
        if (event) await this.applyEvent(event);
      }

      await this.checkDefaults(blockNumber);

      this.lastProcessedBlock = blockNumber;
      await this.store.setCheckpoint(blockNumber);
    }
  }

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
    if (await this.store.hasNotified(notification.loanId)) return;
    await this.store.markNotified(notification.loanId);

    try {
      await this.notifier.notify(notification);
    } catch (error) {
      this.logger.error(
        `LoanScanner: failed to deliver notification for loan ${notification.loanId}: ${String(error)}`,
      );
      throw error;
    }

    await this.store.deletePending(notification.loanId);
  }
}
