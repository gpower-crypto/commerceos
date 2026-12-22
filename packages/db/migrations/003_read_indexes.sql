BEGIN;
CREATE INDEX orders_tenant_updated ON orders(tenant_id,updated_at DESC,id DESC);
CREATE INDEX refunds_tenant_payment_status ON refunds(tenant_id,payment_id,status);
CREATE INDEX refunds_tenant_expiry ON refunds(tenant_id,expires_at DESC,id DESC);
CREATE INDEX refunds_tenant_status_expiry ON refunds(tenant_id,status,expires_at DESC,id DESC);
CREATE INDEX activity_tenant_ordering ON activity(tenant_id,occurred_at DESC,id DESC);
COMMIT;
