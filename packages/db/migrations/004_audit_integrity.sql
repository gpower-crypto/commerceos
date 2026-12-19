BEGIN;
ALTER TABLE orders ADD UNIQUE(tenant_id,id,sku_id);
ALTER TABLE reservations ADD FOREIGN KEY(tenant_id,order_id,sku_id) REFERENCES orders(tenant_id,id,sku_id);
CREATE FUNCTION reject_activity_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Activity is append-only' USING ERRCODE='42501'; END $$;
CREATE TRIGGER activity_no_rewrite BEFORE UPDATE OR DELETE OR TRUNCATE ON activity FOR EACH STATEMENT EXECUTE FUNCTION reject_activity_rewrite();
COMMIT;
