BEGIN;
ALTER TABLE reservations ADD COLUMN close_reason text CHECK(close_reason IN ('CANCELED','EXPIRED'));
CREATE TABLE payments(
 tenant_id uuid NOT NULL,id uuid NOT NULL,order_id uuid NOT NULL,amount_minor bigint NOT NULL CHECK(amount_minor BETWEEN 1 AND 100000000),
 currency text NOT NULL DEFAULT 'USD' CHECK(currency='USD'),status text NOT NULL CHECK(status IN ('STARTING','AWAITING_PAYMENT','VERIFYING','SUCCEEDED','CANCELED_NO_PAY')),
 account text NOT NULL,checkout_session_id text,checkout_status text CHECK(checkout_status IN ('open','complete','expired')),payment_intent_id text,checkout_url text,captured_minor bigint NOT NULL DEFAULT 0,held_minor bigint NOT NULL DEFAULT 0,refunded_minor bigint NOT NULL DEFAULT 0,review_required boolean NOT NULL DEFAULT false,active_refund_id uuid,version bigint NOT NULL DEFAULT 0,last_checked_at timestamptz(3),next_check_at timestamptz(3),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,order_id),UNIQUE(account,checkout_session_id),UNIQUE(account,payment_intent_id),FOREIGN KEY(tenant_id,order_id) REFERENCES orders(tenant_id,id),
 CHECK(captured_minor BETWEEN 0 AND amount_minor AND held_minor>=0 AND refunded_minor>=0 AND held_minor+refunded_minor<=captured_minor)
);
CREATE TABLE refunds(
 tenant_id uuid NOT NULL,id uuid NOT NULL,payment_id uuid NOT NULL,amount_minor bigint NOT NULL CHECK(amount_minor BETWEEN 1 AND 100000000),currency text NOT NULL DEFAULT 'USD' CHECK(currency='USD'),reason text NOT NULL CHECK(reason IN ('PRICING_CORRECTION','CUSTOMER_SERVICE','OTHER')),note text NOT NULL CHECK(length(note) BETWEEN 1 AND 500),
 status text NOT NULL CHECK(status IN ('REQUESTED','APPROVED','SUBMITTING','PENDING','UNKNOWN','SUCCEEDED','FAILED','CANCELED','REJECTED','WITHDRAWN','EXPIRED')),
 requester_id uuid NOT NULL REFERENCES users(id),approver_id uuid REFERENCES users(id),fingerprint text NOT NULL CHECK(fingerprint ~ '^sha256:[0-9a-f]{64}$'),policy_version int NOT NULL DEFAULT 1 CHECK(policy_version=1),expires_at timestamptz(3) NOT NULL,
 account text NOT NULL,provider_id text,last_checked_at timestamptz(3),next_check_at timestamptz(3),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,payment_id,id),UNIQUE(account,provider_id),FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id),CHECK(approver_id IS NULL OR approver_id<>requester_id)
);
ALTER TABLE payments ADD FOREIGN KEY(tenant_id,id,active_refund_id) REFERENCES refunds(tenant_id,payment_id,id);
CREATE TABLE operations(
 tenant_id uuid NOT NULL,id uuid NOT NULL,payment_id uuid NOT NULL,refund_id uuid,kind text NOT NULL CHECK(kind IN ('CHECKOUT_CREATE','CHECKOUT_EXPIRE','REFUND_SUBMIT','PAYMENT_RECONCILE')),state text NOT NULL DEFAULT 'QUEUED' CHECK(state IN ('QUEUED','SUBMITTING','PENDING','UNKNOWN','SUCCEEDED','FAILED','CANCELED','REVIEW_REQUIRED')),
 mutation jsonb,params_hash text,provider_key text,first_possible_submit_at timestamptz(3),last_checked_at timestamptz(3),next_check_at timestamptz(3),
 PRIMARY KEY(tenant_id,id),UNIQUE(provider_key),FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id),FOREIGN KEY(tenant_id,payment_id,refund_id) REFERENCES refunds(tenant_id,payment_id,id),
 CHECK((mutation IS NULL AND params_hash IS NULL AND provider_key IS NULL AND kind='PAYMENT_RECONCILE') OR (mutation IS NOT NULL AND params_hash ~ '^[0-9a-f]{64}$' AND provider_key IS NOT NULL AND kind<>'PAYMENT_RECONCILE')),
 CHECK((kind='REFUND_SUBMIT')=(refund_id IS NOT NULL))
);
CREATE UNIQUE INDEX checkout_once ON operations(tenant_id,payment_id,kind) WHERE kind IN ('CHECKOUT_CREATE','CHECKOUT_EXPIRE','PAYMENT_RECONCILE');
CREATE UNIQUE INDEX refund_operation_once ON operations(tenant_id,refund_id) WHERE refund_id IS NOT NULL;
CREATE FUNCTION immutable_operation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.mutation IS DISTINCT FROM OLD.mutation OR NEW.params_hash IS DISTINCT FROM OLD.params_hash OR NEW.provider_key IS DISTINCT FROM OLD.provider_key OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.payment_id IS DISTINCT FROM OLD.payment_id OR NEW.refund_id IS DISTINCT FROM OLD.refund_id OR (OLD.first_possible_submit_at IS NOT NULL AND NEW.first_possible_submit_at IS DISTINCT FROM OLD.first_possible_submit_at) THEN RAISE EXCEPTION 'immutable operation'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER operation_immutable BEFORE UPDATE ON operations FOR EACH ROW EXECUTE FUNCTION immutable_operation();
CREATE TABLE webhook_inbox(id uuid PRIMARY KEY,account text NOT NULL,event_id text NOT NULL,hint jsonb NOT NULL,status text NOT NULL DEFAULT 'RECEIVED' CHECK(status IN ('RECEIVED','PROCESSING','PROCESSED','QUARANTINED')),received_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(account,event_id));
CREATE TABLE jobs(id uuid PRIMARY KEY,tenant_id uuid REFERENCES tenants(id),kind text NOT NULL CHECK(kind IN ('CHECKOUT_CREATE','CHECKOUT_EXPIRE','PAYMENT_RECONCILE','REFUND_SUBMIT','REFUND_RECONCILE','INBOX_PROCESS','HOLD_SWEEP','APPROVAL_SWEEP')),target_id uuid NOT NULL,operation_id uuid,correlation_id text NOT NULL,dedupe_key text NOT NULL UNIQUE,state text NOT NULL DEFAULT 'QUEUED' CHECK(state IN ('QUEUED','LEASED','DONE','QUARANTINED')),attempt int NOT NULL DEFAULT 0,next_run_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),lease_token uuid,lease_until timestamptz(3),last_error text,FOREIGN KEY(tenant_id,operation_id) REFERENCES operations(tenant_id,id),CHECK((state='LEASED')=(lease_token IS NOT NULL AND lease_until IS NOT NULL)),CHECK(tenant_id IS NOT NULL OR kind IN ('INBOX_PROCESS','HOLD_SWEEP','APPROVAL_SWEEP')));
CREATE INDEX jobs_due ON jobs(next_run_at,id) WHERE state IN ('QUEUED','LEASED');
CREATE INDEX refunds_due ON refunds(expires_at) WHERE status='REQUESTED';
CREATE TABLE sessions(sid varchar PRIMARY KEY,sess json NOT NULL,expire timestamp(6) NOT NULL);
CREATE INDEX sessions_expire ON sessions(expire);
COMMIT;
