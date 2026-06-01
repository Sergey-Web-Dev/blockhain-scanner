import { Block } from '../types';

/**
 * A sample happy-path chain: swap-101 completes across 3 blocks.
 * The scanner should emit one SwapNotification with outcome "filled".
 */
export const HAPPY_PATH_CHAIN: Block[] = [
  {
    number: 1000,
    hash: '0xblock1000',
    parentHash: '0xblock999',
    logs: [
      {
        address: '0xVaultSwap',
        event: 'SwapRequested',
        args: {
          txHash: '0xtx_a',
          swapId: 'swap-101',
          user: '0xAlice',
          tokenIn: 'LTC',
          tokenOut: 'BTC',
          amountIn: '10000000',
        },
      },
    ],
  },
  {
    number: 1001,
    hash: '0xblock1001',
    parentHash: '0xblock1000',
    logs: [
      {
        address: '0xVaultSwap',
        event: 'FundsLocked',
        args: {
          txHash: '0xtx_b',
          swapId: 'swap-101',
          vault: '0xVault1',
          amountIn: '10000000',
        },
      },
    ],
  },
  {
    number: 1002,
    hash: '0xblock1002',
    parentHash: '0xblock1001',
    logs: [
      {
        address: '0xVaultSwap',
        event: 'SwapSettled',
        args: {
          txHash: '0xtx_c',
          swapId: 'swap-101',
          amountOut: '9950000',
          status: 'filled',
        },
      },
    ],
  },
];

/**
 * A sample loan chain:
 *   - loan-1 is repaid before its dueBlock (2003) -> outcome "repaid"
 *   - loan-2 reaches its dueBlock (2002) with no repayment -> outcome "defaulted"
 */
export const LOAN_CHAIN: Block[] = [
  {
    number: 2000,
    hash: '0xloan2000',
    parentHash: '0xloan1999',
    logs: [
      {
        address: '0xVaultSwap',
        event: 'LoanRequested',
        args: { txHash: '0xln_a', loanId: 'loan-1', borrower: '0xBob', amount: '1000', dueBlock: 2003 },
      },
      {
        address: '0xVaultSwap',
        event: 'LoanRequested',
        args: { txHash: '0xln_b', loanId: 'loan-2', borrower: '0xCarol', amount: '500', dueBlock: 2002 },
      },
    ],
  },
  {
    number: 2001,
    hash: '0xloan2001',
    parentHash: '0xloan2000',
    logs: [
      {
        address: '0xVaultSwap',
        event: 'LoanRepaid',
        args: { txHash: '0xln_c', loanId: 'loan-1', borrower: '0xBob', amountRepaid: '1000' },
      },
    ],
  },
  { number: 2002, hash: '0xloan2002', parentHash: '0xloan2001', logs: [] },
];
