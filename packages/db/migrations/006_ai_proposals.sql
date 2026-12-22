BEGIN;
ALTER TABLE payments ADD UNIQUE(tenant_id,id,order_id);
CREATE TABLE ai_proposals(
 tenant_id uuid NOT NULL,id uuid NOT NULL,actor_id uuid NOT NULL REFERENCES users(id),request_key uuid NOT NULL,input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'),
 order_id uuid NOT NULL,payment_id uuid NOT NULL,order_version bigint NOT NULL,payment_version bigint NOT NULL,
 proposal jsonb NOT NULL,expires_at timestamptz(3) NOT NULL,consumed_refund_id uuid,consumed_at timestamptz(3),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,actor_id,request_key),UNIQUE(tenant_id,consumed_refund_id),
 FOREIGN KEY(tenant_id,payment_id,order_id) REFERENCES payments(tenant_id,id,order_id),
 FOREIGN KEY(tenant_id,payment_id,consumed_refund_id) REFERENCES refunds(tenant_id,payment_id,id),
 CHECK((consumed_refund_id IS NULL)=(consumed_at IS NULL))
);
CREATE INDEX ai_proposals_owner ON ai_proposals(tenant_id,actor_id,expires_at);
CREATE FUNCTION protect_ai_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Proposal history is immutable' USING ERRCODE='42501'; END IF;
 IF OLD.consumed_refund_id IS NOT NULL OR NEW.consumed_refund_id IS NULL OR
 (to_jsonb(NEW)-'consumed_refund_id'-'consumed_at') IS DISTINCT FROM (to_jsonb(OLD)-'consumed_refund_id'-'consumed_at')
 THEN RAISE EXCEPTION 'Proposal may only be consumed once' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER ai_proposal_one_use BEFORE UPDATE OR DELETE ON ai_proposals FOR EACH ROW EXECUTE FUNCTION protect_ai_proposal();
COMMIT;
