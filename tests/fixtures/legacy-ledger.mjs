import { LedgerKernel } from '../../scripts/ledger.mjs';

// Model the persisted pre-policy format, never an opt-out field on a new plan.
export function legacyLedger(plan) {
  const state = new LedgerKernel(plan).toJSON();
  for (const field of ['execution_policy', 'accepted_results', 'accepted_files', 'final_gate',
    'repair_queue', 'repair_attempted', 'repairs_used', 'pending_review']) delete state[field];
  return LedgerKernel.fromJSON(state);
}
