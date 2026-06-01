import {
  FundsLockedEvent,
  FundsLockFailedEvent,
  SwapCancelledEvent,
  SwapRequestedEvent,
  SwapSettledEvent,
} from './types';

export interface SwapState {
  requested?: SwapRequestedEvent;
  fundsLocked?: FundsLockedEvent;
  settled?: SwapSettledEvent;
  lockFailed?: FundsLockFailedEvent;
  cancelled?: SwapCancelledEvent;
}

export interface SwapStateStore {
  getCheckpoint(): Promise<number | undefined>;
  setCheckpoint(block: number): Promise<void>;

  getPending(swapId: string): Promise<SwapState | undefined>;
  setPending(swapId: string, state: SwapState): Promise<void>;
  deletePending(swapId: string): Promise<void>;

  hasNotified(swapId: string): Promise<boolean>;
  markNotified(swapId: string): Promise<void>;
}

export class InMemorySwapStateStore implements SwapStateStore {
  private checkpoint: number | undefined;
  private pending = new Map<string, SwapState>();
  private notified = new Set<string>();

  async getCheckpoint(): Promise<number | undefined> {
    return this.checkpoint;
  }

  async setCheckpoint(block: number): Promise<void> {
    this.checkpoint = block;
  }

  async getPending(swapId: string): Promise<SwapState | undefined> {
    const state = this.pending.get(swapId);
    return state ? { ...state } : undefined;
  }

  async setPending(swapId: string, state: SwapState): Promise<void> {
    this.pending.set(swapId, { ...state });
  }

  async deletePending(swapId: string): Promise<void> {
    this.pending.delete(swapId);
  }

  async hasNotified(swapId: string): Promise<boolean> {
    return this.notified.has(swapId);
  }

  async markNotified(swapId: string): Promise<void> {
    this.notified.add(swapId);
  }
}
