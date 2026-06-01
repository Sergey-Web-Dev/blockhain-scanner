// ── Blockchain primitives - DO NOT TOUCH --────────────────────────────────────

export interface RawLog {
  address: string;   // contract address
  event: string;     // event name
  args: Record<string, string | number>;
}

export interface Block {
  number: number;
  hash: string;
  parentHash: string;
  logs: RawLog[];
}

// ── VaultSwap protocol events ─────────────────────────────────────────────────

export interface SwapRequestedEvent {
  type: 'SwapRequested';
  swapId: string;
  user: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  blockNumber: number;
  txHash: string;
}

export interface FundsLockedEvent {
  type: 'FundsLocked';
  swapId: string;
  vault: string;
  amountIn: string;
  blockNumber: number;
  txHash: string;
}

export interface SwapSettledEvent {
  type: 'SwapSettled';
  swapId: string;
  amountOut: string;
  status: 'filled' | 'expired';
  blockNumber: number;
  txHash: string;
}

export interface FundsLockFailedEvent {
  type: 'FundsLockFailed';
  swapId: string;
  vault: string;
  reason: string;
  blockNumber: number;
  txHash: string;
}

export interface SwapCancelledEvent {
  type: 'SwapCancelled';
  swapId: string;
  cancelledBy: 'user' | 'protocol';
  reason: string;
  blockNumber: number;
  txHash: string;
}

export type SwapEvent =
  | SwapRequestedEvent
  | FundsLockedEvent
  | SwapSettledEvent
  | FundsLockFailedEvent
  | SwapCancelledEvent;

// ── Notification ──────────────────────────────────────────────────────────────

export type SwapOutcome = 'filled' | 'expired' | 'lock_failed' | 'cancelled';

interface SwapNotificationBase {
  swapId: string;
  outcome: SwapOutcome;
  requested: SwapRequestedEvent;
}

export interface SwapSettledNotification extends SwapNotificationBase {
  outcome: 'filled' | 'expired';
  fundsLocked: FundsLockedEvent;
  settled: SwapSettledEvent;
}

export interface SwapLockFailedNotification extends SwapNotificationBase {
  outcome: 'lock_failed';
  lockFailed: FundsLockFailedEvent;
}

export interface SwapCancelledNotification extends SwapNotificationBase {
  outcome: 'cancelled';
  fundsLocked?: FundsLockedEvent;
  cancelled: SwapCancelledEvent;
}

export type SwapNotification =
  | SwapSettledNotification
  | SwapLockFailedNotification
  | SwapCancelledNotification;

// ── Node interface ────────────────────────────────────────────────────────────

export interface IBlockchainNode {
  getLatestBlockNumber(): Promise<number>;
  getBlock(blockNumber: number): Promise<Block>;
}

// ── Notifier interface ────────────────────────────────────────────────────────

export interface INotifier {
  notify(notification: SwapNotification): Promise<void>;
}
