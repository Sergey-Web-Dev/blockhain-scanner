import { SimulatedNode } from './node';
import { VaultSwapScanner } from './scanner';
import { SwapNotification, INotifier } from './types';
import { LoanScanner } from './loanScanner';
import { ILoanNotifier, LoanNotification } from './loanTypes';
import { HAPPY_PATH_CHAIN, LOAN_CHAIN } from './fixtures/chain';

class ConsoleNotifier implements INotifier {
  async notify(n: SwapNotification): Promise<void> {
    console.log(`\n[NOTIFICATION] Swap ${n.swapId} — ${n.outcome.toUpperCase()}`);
    console.log(`  Requested : block ${n.requested.blockNumber}, ${n.requested.amountIn} ${n.requested.tokenIn} → ${n.requested.tokenOut}`);

    switch (n.outcome) {
      case 'filled':
      case 'expired':
        console.log(`  Locked    : block ${n.fundsLocked.blockNumber}`);
        console.log(`  Settled   : block ${n.settled.blockNumber}, out=${n.settled.amountOut}`);
        break;
      case 'lock_failed':
        console.log(`  LockFailed: block ${n.lockFailed.blockNumber}, reason=${n.lockFailed.reason}`);
        break;
      case 'cancelled':
        if (n.fundsLocked) console.log(`  Locked    : block ${n.fundsLocked.blockNumber}`);
        console.log(`  Cancelled : block ${n.cancelled.blockNumber}, by=${n.cancelled.cancelledBy}, reason=${n.cancelled.reason}`);
        break;
    }
  }
}

class ConsoleLoanNotifier implements ILoanNotifier {
  async notify(n: LoanNotification): Promise<void> {
    console.log(`\n[NOTIFICATION] Loan ${n.loanId} — ${n.outcome.toUpperCase()}`);
    console.log(`  Requested : block ${n.requested.blockNumber}, amount=${n.requested.amount}, dueBlock=${n.requested.dueBlock}`);
    if (n.outcome === 'repaid') {
      console.log(`  Repaid    : block ${n.repaid.blockNumber}, amountRepaid=${n.repaid.amountRepaid}`);
    } else {
      console.log(`  Defaulted : dueBlock ${n.requested.dueBlock} reached with no repayment`);
    }
  }
}

async function main() {
  // Suggestion: finite fixtures, so disable finality buffering to see emissions
  const swapNode = new SimulatedNode(HAPPY_PATH_CHAIN);
  const swapScanner = new VaultSwapScanner(swapNode, new ConsoleNotifier(), 999, { confirmations: 0 });
  await swapScanner.start();
  console.log('\nSwap scanner finished.');

  const loanNode = new SimulatedNode(LOAN_CHAIN);
  const loanScanner = new LoanScanner(loanNode, new ConsoleLoanNotifier(), 1999, { confirmations: 0 });
  await loanScanner.start();
  console.log('\nLoan scanner finished.');
}

main().catch(console.error);
