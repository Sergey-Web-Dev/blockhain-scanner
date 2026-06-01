import { LoanRepaidEvent, LoanRequestedEvent } from './loanTypes';

export interface LoanState {
  requested?: LoanRequestedEvent;
  repaid?: LoanRepaidEvent;
}

export interface LoanStateStore {
  getCheckpoint(): Promise<number | undefined>;
  setCheckpoint(block: number): Promise<void>;

  getPending(loanId: string): Promise<LoanState | undefined>;
  setPending(loanId: string, state: LoanState): Promise<void>;
  deletePending(loanId: string): Promise<void>;
  listPending(): Promise<Array<{ loanId: string; state: LoanState }>>;

  hasNotified(loanId: string): Promise<boolean>;
  markNotified(loanId: string): Promise<void>;
}

export class InMemoryLoanStateStore implements LoanStateStore {
  private checkpoint: number | undefined;
  private pending = new Map<string, LoanState>();
  private notified = new Set<string>();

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

  async markNotified(loanId: string): Promise<void> {
    this.notified.add(loanId);
  }
}
