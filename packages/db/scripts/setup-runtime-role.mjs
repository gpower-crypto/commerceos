// Run only as the local sandbox database owner after migration. Do not expose or print passwords.
import pg from "pg";
const raw=process.env.DATABASE_URL,password=process.env.COMMERCEOS_RUNTIME_DB_PASSWORD;
if(!raw||!password||password.length<24)throw Error("DATABASE_URL and a locally generated runtime password (24+ chars) required");
const url=new URL(raw);
if(!["127.0.0.1","localhost"].includes(url.hostname)||url.pathname!=="/commerceos_sandbox")throw Error("Only the dedicated local sandbox database is supported");
const pool=new pg.Pool({connectionString:raw}),db=await pool.connect();
try{
 await db.query("BEGIN");
 const name="commerceos_runtime";
 const prior=(await db.query("SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",[name])).rows[0];
 if(prior&&(prior.rolsuper||prior.rolcreatedb||prior.rolcreaterole||prior.rolreplication||prior.rolbypassrls))throw Error("Existing runtime role has unsafe privileges");
 if(prior&&(await db.query("SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=$1",[name])).rowCount)throw Error("Runtime role must not inherit other roles");
 const statement=(await db.query("SELECT format($1::text,$2::text) AS sql",[prior?"ALTER ROLE commerceos_runtime WITH LOGIN NOINHERIT PASSWORD %L":"CREATE ROLE commerceos_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L",password])).rows[0].sql;
 await db.query(statement);
 await db.query("GRANT CONNECT ON DATABASE commerceos_sandbox TO commerceos_runtime");
 await db.query("GRANT USAGE ON SCHEMA public TO commerceos_runtime");
 await db.query("GRANT SELECT ON tenants,users,memberships,catalog_skus,schema_migrations TO commerceos_runtime");
 await db.query("GRANT SELECT,UPDATE ON inventory TO commerceos_runtime");
 await db.query("GRANT SELECT,INSERT,UPDATE ON orders,reservations,payments,refunds,operations,jobs,webhook_inbox TO commerceos_runtime");
 await db.query("GRANT SELECT,INSERT ON command_receipts,activity TO commerceos_runtime");
 await db.query("GRANT SELECT,INSERT,UPDATE,DELETE ON sessions TO commerceos_runtime");
 if((await db.query("SELECT to_regclass('public.ai_proposals') AS name")).rows[0].name){await db.query("GRANT SELECT,INSERT ON ai_proposals TO commerceos_runtime");await db.query("GRANT UPDATE(consumed_refund_id,consumed_at) ON ai_proposals TO commerceos_runtime");}
 await db.query("GRANT EXECUTE ON FUNCTION lock_active_membership(uuid,uuid) TO commerceos_runtime");
 // Remove accidental write grants on identity/catalog/audit tables and public schema creation.
 await db.query("REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON tenants,users,memberships,catalog_skus,schema_migrations FROM commerceos_runtime");
 await db.query("REVOKE UPDATE,DELETE,TRUNCATE ON activity,command_receipts FROM commerceos_runtime");
 await db.query("REVOKE CREATE ON SCHEMA public FROM commerceos_runtime");
 await db.query("COMMIT");console.log("Local sandbox runtime role provisioned. Use its separate connection string for API and worker; retain owner URL for migrations/seed only.");
}catch{await db.query("ROLLBACK");throw Error("Runtime role setup failed; inspect local DB permissions without printing secret values.");}finally{db.release();await pool.end();}
