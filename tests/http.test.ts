import { describe,it,expect } from "vitest";
import { routes,errorStatuses,MutationHeaders,ErrorCode } from "../packages/contracts/src/index.js";
import { ids, receipt, orders, errors, session } from "./fixtures/commerce.js";
import { signedRefundFixture,alteredRefundFixture,signFixture } from "./fixtures/stripe.js";
describe("HTTP surface",()=>{
 it("has unique method/path pairs",()=>{const pairs=Object.values(routes).map(r=>r.method+" "+r.path);expect(new Set(pairs).size).toBe(pairs.length)});
 it("validates response fixtures and role/session boundaries",()=>{expect(routes.checkout.response.parse(receipt)).toEqual(receipt);expect(routes.order.response.parse(orders.unknown)).toEqual(orders.unknown);expect(routes.session.response.parse(session)).toEqual(session);expect(errorStatuses[errors.notFound.error.code]).toBe(404);expect(Object.keys(errorStatuses).sort()).toEqual([...ErrorCode.options].sort())});
 it("requires UUID idempotency key and CSRF/Origin headers",()=>{expect(MutationHeaders.safeParse({"idempotency-key":ids.command,"x-csrf-token":session.csrfToken,origin:"https://example.test"}).success).toBe(true);expect(MutationHeaders.safeParse({"idempotency-key":ids.command}).success).toBe(false)});
 it("provides deterministic raw-body tampering fixture (actual SDK verification is W2)",()=>{expect(signFixture(signedRefundFixture.raw)).toBe(signedRefundFixture.signature);expect(signFixture(alteredRefundFixture.raw)).not.toBe(alteredRefundFixture.signature)});
});
