import { z } from "zod";
import { Id, Session, OrdersQuery, OrdersPage, OrderDetail, InventoryQuery, InventoryPage, ActivityQuery, ActivityPage, RefundsQuery, RefundsPage, RefundDetail, Operation, CreateOrder, VersionedCommand, RequestRefund, ApproveRefund, RejectRefund, EmptyCommand, Receipt } from "./schemas.js";
export const TenantParams=z.strictObject({tenantId:Id});
export const ResourceParams=TenantParams.extend({id:Id});
export const MutationHeaders=z.object({"idempotency-key":Id,"x-csrf-token":z.string().min(32),"origin":z.url()});
export const WebhookAcknowledgement=z.strictObject({received:z.literal(true)});
const prefix="/api/v1/tenants/:tenantId";
export const routes={
 session:{method:"GET",path:"/api/v1/session",response:Session,status:200},
 logout:{method:"POST",path:"/api/v1/session/logout",status:204},
 orders:{method:"GET",path:prefix+"/orders",params:TenantParams,query:OrdersQuery,response:OrdersPage,status:200},
 order:{method:"GET",path:prefix+"/orders/:id",params:ResourceParams,response:OrderDetail,status:200},
 inventory:{method:"GET",path:prefix+"/inventory",params:TenantParams,query:InventoryQuery,response:InventoryPage,status:200},
 activity:{method:"GET",path:prefix+"/orders/:id/activity",params:ResourceParams,query:ActivityQuery,response:ActivityPage,status:200},
 refunds:{method:"GET",path:prefix+"/refunds",params:TenantParams,query:RefundsQuery,response:RefundsPage,status:200},
 refund:{method:"GET",path:prefix+"/refunds/:id",params:ResourceParams,response:RefundDetail,status:200},
 operation:{method:"GET",path:prefix+"/operations/:id",params:ResourceParams,response:Operation,status:200},
 createOrder:{method:"POST",path:prefix+"/orders",params:TenantParams,body:CreateOrder,response:Receipt,status:201},
 reserve:{method:"POST",path:prefix+"/orders/:id/reserve",params:ResourceParams,body:VersionedCommand,response:Receipt,status:200},
 cancel:{method:"POST",path:prefix+"/orders/:id/cancel",params:ResourceParams,body:VersionedCommand,response:Receipt,status:[200,202]},
 checkout:{method:"POST",path:prefix+"/orders/:id/checkout",params:ResourceParams,body:VersionedCommand,response:Receipt,status:202},
 requestRefund:{method:"POST",path:prefix+"/orders/:id/refunds",params:ResourceParams,body:RequestRefund,response:Receipt,status:201},
 approveRefund:{method:"POST",path:prefix+"/refunds/:id/approve",params:ResourceParams,body:ApproveRefund,response:Receipt,status:202},
 rejectRefund:{method:"POST",path:prefix+"/refunds/:id/reject",params:ResourceParams,body:RejectRefund,response:Receipt,status:200},
 withdrawRefund:{method:"POST",path:prefix+"/refunds/:id/withdraw",params:ResourceParams,body:EmptyCommand,response:Receipt,status:200},
 reconcile:{method:"POST",path:prefix+"/orders/:id/reconcile",params:ResourceParams,body:EmptyCommand,response:Receipt,status:202},
 webhook:{method:"POST",path:"/webhooks/stripe",response:WebhookAcknowledgement,status:200}
} as const;
export const errorStatuses={MALFORMED_JSON:400,INVALID_ID:400,INVALID_CURSOR:400,UNAUTHENTICATED:401,FORBIDDEN:403,CSRF_INVALID:403,NOT_FOUND:404,STOCK_CONFLICT:409,INVALID_TRANSITION:409,IDEMPOTENCY_MISMATCH:409,REFUND_LIMIT:409,STALE_APPROVAL:409,PAYMENT_UNCERTAIN:409,SELF_APPROVAL:409,INVENTORY_REVIEW_REQUIRED:409,VALIDATION_ERROR:422,RATE_LIMITED:429,TEMPORARILY_UNAVAILABLE:503,INTERNAL_ERROR:500} as const;
