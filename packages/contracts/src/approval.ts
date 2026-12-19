import { z } from "zod";
import { Id, Currency, PositiveMoney, Reason, Note, Instant, Version } from "./schemas.js";
// Persist approval expiry with millisecond precision (timestamptz(3)); refuse lossy input.
// Equivalent timezone representations and UUID case serialize identically.
const ApprovalExpiry=Instant.refine(v=>! /\.\d{4,}(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)),{message:"Approval expiry requires millisecond precision"});
export const ApprovalTerms = z.strictObject({tenantId:Id,orderId:Id,paymentId:Id,refundId:Id,amountMinor:PositiveMoney,currency:Currency,reason:Reason,note:Note,requesterId:Id,policyVersion:Version,expiresAt:ApprovalExpiry});
export type ApprovalTerms = z.infer<typeof ApprovalTerms>;
// Canonical array, normalized UTC milliseconds, lowercase UUIDs, validated trimmed note.
// SHA-256 over UTF-8 bytes server-side. Hash alone never authorizes an approval.
export function canonicalApproval(input:ApprovalTerms):string {
 const t=ApprovalTerms.parse(input);
 return JSON.stringify(["commerceos/refund-approval/v1",t.tenantId.toLowerCase(),t.orderId.toLowerCase(),t.paymentId.toLowerCase(),t.refundId.toLowerCase(),t.amountMinor,t.currency,t.reason,t.note,t.requesterId.toLowerCase(),t.policyVersion,new Date(t.expiresAt).toISOString()]);
}
