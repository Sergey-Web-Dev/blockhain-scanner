import { LoanEvent, LoanNotification, LoanRepaidEvent, LoanRequestedEvent } from './loanTypes';

export interface LoanState {
  requested?: LoanRequestedEvent;
  repaid?: LoanRepaidEvent;
}

// Per-block reorg journal — restart-safe rollback.
export interface LoanBlockRecord {
  hash: string;
  applied: LoanEvent[];
}

export interface LoanOutboxEntry {
  loanId: string;
  notification: LoanNotification;
}

export interface LoanStateStore {
  getCheckpoint(): Promise<number | undefined>;
  setCheckpoint(block: number): Promise<void>;

  getPending(loanId: string): Promise<LoanState | undefined>;
  setPending(loanId: string, state: LoanState): Promise<void>;
  deletePending(loanId: string): Promise<void>;
  listPending(): Promise<Array<{ loanId: string; state: LoanState }>>;

  hasNotified(loanId: string): Promise<boolean>;
  // atomic reserve — parallel-safe
  markNotifiedIfAbsent(loanId: string): Promise<boolean>;

  // reorg journal — restart-safe
  getBlockHash(blockNumber: number): Promise<string | undefined>;
  recordBlock(blockNumber: number, hash: string, applied: LoanEvent[]): Promise<void>;
  getApplied(blockNumber: number): Promise<LoanEvent[]>;
  deleteBlock(blockNumber: number): Promise<void>;
  pruneBlocksBelow(floor: number): Promise<void>;

  // delivery outbox — at-least-once
  enqueueOutbox(loanId: string, notification: LoanNotification): Promise<void>;
  listOutbox(): Promise<LoanOutboxEntry[]>;
  markDelivered(loanId: string): Promise<void>;
}

export class InMemoryLoanStateStore implements LoanStateStore {
  private checkpoint: number | undefined;
  private pending = new Map<string, LoanState>();
  private notified = new Set<string>();
  private blocks = new Map<number, LoanBlockRecord>();
  private outbox = new Map<string, LoanNotification>();

  async getCheckpoint(): Promise<number | undefined> {
    return this.checkpoint;
  }

  async setCheckpoint(block: number): Promise<void> {
    this.checkpoint = block;
  }

  async getPending(loanId: string): Promise<LoanState | undefined> {
    const state = this.pending.get(loanId);
    return state ? { ...state } : undefined;
  }

  async setPending(loanId: string, state: LoanState): Promise<void> {
    this.pending.set(loanId, { ...state });
  }

  async deletePending(loanId: string): Promise<void> {
    this.pending.delete(loanId);
  }

  async listPending(): Promise<Array<{ loanId: string; state: LoanState }>> {
    return Array.from(this.pending.entries()).map(([loanId, state]) => ({ loanId, state: { ...state } }));
  }

  async hasNotified(loanId: string): Promise<boolean> {
    return this.notified.has(loanId);
  }

  // Suggestion: --- prod: unique-constraint INSERT / SETNX
  async markNotifiedIfAbsent(loanId: string): Promise<boolean> {
    if (this.notified.has(loanId)) return false;
    this.notified.add(loanId);
    return true;
  }

  async getBlockHash(blockNumber: number): Promise<string | undefined> {
    return this.blocks.get(blockNumber)?.hash;
  }

  async recordBlock(blockNumber: number, hash: string, applied: LoanEvent[]): Promise<void> {
    this.blocks.set(blockNumber, { hash, applied: [...applied] });
  }

  async getApplied(blockNumber: number): Promise<LoanEvent[]> {
    return [...(this.blocks.get(blockNumber)?.applied ?? [])];
  }

  async deleteBlock(blockNumber: number): Promise<void> {
    this.blocks.delete(blockNumber);
  }

  async pruneBlocksBelow(floor: number): Promise<void> {
    for (const blockNumber of this.blocks.keys()) {
      if (blockNumber < floor) this.blocks.delete(blockNumber);
    }
  }

  async enqueueOutbox(loanId: string, notification: LoanNotification): Promise<void> {
    this.outbox.set(loanId, notification);
  }

  async listOutbox(): Promise<LoanOutboxEntry[]> {
    return Array.from(this.outbox.entries()).map(([loanId, notification]) => ({ loanId, notification }));
  }

  async markDelivered(loanId: string): Promise<void> {
    this.outbox.delete(loanId);
  }
}
