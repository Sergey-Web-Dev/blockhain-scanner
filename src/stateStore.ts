import {
  FundsLockedEvent,
  FundsLockFailedEvent,
  SwapCancelledEvent,
  SwapEvent,
  SwapNotification,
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

export interface BlockRecord {
  hash: string;
  applied: SwapEvent[];
}

export interface OutboxEntry {
  swapId: string;
  notification: SwapNotification;
}

export interface SwapStateStore {
  getCheckpoint(): Promise<number | undefined>;
  setCheckpoint(block: number): Promise<void>;

  getPending(swapId: string): Promise<SwapState | undefined>;
  setPending(swapId: string, state: SwapState): Promise<void>;
  deletePending(swapId: string): Promise<void>;

  hasNotified(swapId: string): Promise<boolean>;
  // atomic reserve — parallel-safe
  markNotifiedIfAbsent(swapId: string): Promise<boolean>;

  // reorg journal — restart-safe
  getBlockHash(blockNumber: number): Promise<string | undefined>;
  recordBlock(blockNumber: number, hash: string, applied: SwapEvent[]): Promise<void>;
  getApplied(blockNumber: number): Promise<SwapEvent[]>;
  deleteBlock(blockNumber: number): Promise<void>;
  pruneBlocksBelow(floor: number): Promise<void>;

  // delivery outbox — at-least-once
  enqueueOutbox(swapId: string, notification: SwapNotification): Promise<void>;
  listOutbox(): Promise<OutboxEntry[]>;
  markDelivered(swapId: string): Promise<void>;
}

export class InMemorySwapStateStore implements SwapStateStore {
  private checkpoint: number | undefined;
  private pending = new Map<string, SwapState>();
  private notified = new Set<string>();
  private blocks = new Map<number, BlockRecord>();
  private outbox = new Map<string, SwapNotification>();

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

  // Suggestions: --- prod: unique-constraint INSERT / SETNX
  async markNotifiedIfAbsent(swapId: string): Promise<boolean> {
    if (this.notified.has(swapId)) return false;
    this.notified.add(swapId);
    return true;
  }

  async getBlockHash(blockNumber: number): Promise<string | undefined> {
    return this.blocks.get(blockNumber)?.hash;
  }

  async recordBlock(blockNumber: number, hash: string, applied: SwapEvent[]): Promise<void> {
    this.blocks.set(blockNumber, { hash, applied: [...applied] });
  }

  async getApplied(blockNumber: number): Promise<SwapEvent[]> {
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

  async enqueueOutbox(swapId: string, notification: SwapNotification): Promise<void> {
    this.outbox.set(swapId, notification);
  }

  async listOutbox(): Promise<OutboxEntry[]> {
    return Array.from(this.outbox.entries()).map(([swapId, notification]) => ({ swapId, notification }));
  }

  async markDelivered(swapId: string): Promise<void> {
    this.outbox.delete(swapId);
  }
}
