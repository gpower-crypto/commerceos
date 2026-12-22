import {readFile,readdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import pg from "pg";
if(!process.env.DATABASE_URL)throw Error("DATABASE_URL required");
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const client=await pool.connect();
try{
 await client.query("SELECT pg_advisory_lock(814102)");
 await client.query("CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT clock_timestamp())");
 for(const name of (await readdir(new URL("../migrations/",import.meta.url))).filter(n=>n.endsWith(".sql")).sort()){
  const sql=await readFile(new URL("../migrations/"+name,import.meta.url),"utf8"),sha=createHash("sha256").update(sql).digest("hex");
  const prior=(await client.query("SELECT sha256 FROM schema_migrations WHERE name=$1",[name])).rows[0];
  if(prior){if(prior.sha256!==sha)throw Error("Modified migration "+name);continue;}
  // Migration body and registry row commit together.
  const body=sql.replace(/^BEGIN;\s*/,"").replace(/\s*COMMIT;\s*$/,"");
  await client.query("BEGIN");try{await client.query(body);await client.query("INSERT INTO schema_migrations(name,sha256) VALUES($1,$2)",[name,sha]);await client.query("COMMIT");console.log(name+" applied");}catch(e){await client.query("ROLLBACK");throw e;}
 }
}finally{await client.query("SELECT pg_advisory_unlock(814102)");client.release();await pool.end();}
