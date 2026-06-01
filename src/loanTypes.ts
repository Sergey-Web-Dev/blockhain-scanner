export interface LoanRequestedEvent {
  type: 'LoanRequested';
  loanId: string;
  borrower: string;
  amount: string;
  dueBlock: number;
  blockNumber: number;
  txHash: string;
}

export interface LoanRepaidEvent {
  type: 'LoanRepaid';
  loanId: string;
  borrower: string;
  amountRepaid: string;
  blockNumber: number;
  txHash: string;
}

export type LoanEvent = LoanRequestedEvent | LoanRepaidEvent;

export type LoanOutcome = 'repaid' | 'defaulted';

interface LoanNotificationBase {
  loanId: string;
  outcome: LoanOutcome;
  requested: LoanRequestedEvent;
}

export interface LoanRepaidNotification extends LoanNotificationBase {
  outcome: 'repaid';
  repaid: LoanRepaidEvent;
}

export interface LoanDefaultedNotification extends LoanNotificationBase {
  outcome: 'defaulted';
}

export type LoanNotification = LoanRepaidNotification | LoanDefaultedNotification;

export interface ILoanNotifier {
  notify(notification: LoanNotification): Promise<void>;
}
