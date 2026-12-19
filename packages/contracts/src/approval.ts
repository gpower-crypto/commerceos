import { z } from "zod";
import { Id, Currency, PositiveMoney, Reason, Note, Instant, Version } from "./schemas.js";
export const ApprovalTerms = z.strictObject({tenantId:Id,orderId:Id,paymentId:Id,refundId:Id,amountMinor:PositiveMoney,currency:Currency,reason:Reason,note:Note,requesterId:Id,policyVersion:Version,expiresAt:Instant});
export type ApprovalTerms = z.infer<typeof ApprovalTerms>;
// Canonical array rather than property order; hash UTF-8 bytes with SHA-256 server-side.
// No client approval authority: hash is only an exact immutable intent binding.
export function canonicalApproval(input:ApprovalTerms):string {
 const t=ApprovalTerms.parse(input);
 return JSON.stringify(["commerceos/refund-approval/v1",t.tenantId,t.orderId,t.paymentId,t.refundId,t.amountMinor,t.currency,t.reason,t.note,t.requesterId,t.policyVersion,t.expiresAt]);
}
