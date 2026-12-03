// What each human signature covers, in one place, so the ledger check (#506) can verify a signed row
// with the same statement the policy code signed it with.

import { canonicalJSON } from './canonical.mjs';

export const approvalStatement = (binding, role, approver) => canonicalJSON({ binding, role, approver, purpose: 'unknot-approval-v1' });
export const laneStatement = (lane, approver) => canonicalJSON({ lane, approver, purpose: 'unknot-lane-approval-v1' });
export const delegationStatement = (delegation, approver) => canonicalJSON({ delegation, approver, purpose: 'unknot-delegation-approval-v1' });
