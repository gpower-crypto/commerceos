import pg from "pg";
if(process.env.COMMERCEOS_SEED_SYNTHETIC!=="1"||!process.env.DATABASE_URL)throw Error("Explicit synthetic seed flag and DATABASE_URL required");
const operator=process.env.GOOGLE_OPERATOR_SUB,finance=process.env.GOOGLE_FINANCE_SUB;
if(!operator||!finance||operator===finance)throw Error("Two distinct allowlisted Google subjects required");
const viewer=process.env.GOOGLE_VIEWER_SUB,foreign=process.env.GOOGLE_FOREIGN_SUB;
const subjects=[operator,finance,viewer,foreign].filter(Boolean);if(new Set(subjects).size!==subjects.length)throw Error("Seed subjects must be distinct");
const tenants=[["10000000-0000-4000-8000-000000000001","Northstar Supply"],["10000000-0000-4000-8000-000000000002","Cedar"]];
const users=[
 ["20000000-0000-4000-8000-000000000001",operator,"Alex",tenants[0][0],"operator"],
 ["20000000-0000-4000-8000-000000000002",finance,"Sam",tenants[0][0],"finance"],
 ...(viewer?[["20000000-0000-4000-8000-000000000003",viewer,"Taylor",tenants[0][0],"viewer"]]:[]),
 ...(foreign?[["20000000-0000-4000-8000-000000000004",foreign,"Jordan",tenants[1][0],"operator"]]:[])
];
const catalog=[{tenant:tenants[0][0],id:"30000000-0000-4000-8000-000000000001",code:"BAG-01",name:"Field bag",price:10000,stock:1},{tenant:tenants[1][0],id:"30000000-0000-4000-8000-000000000002",code:"CED-01",name:"Cedar field kit",price:4500,stock:5}];
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});const db=await pool.connect();
try{
 await db.query("BEGIN");
 for(const t of tenants){await db.query("INSERT INTO tenants(id,name) VALUES($1,$2) ON CONFLICT(id) DO NOTHING",t);const actual=(await db.query("SELECT name FROM tenants WHERE id=$1",[t[0]])).rows[0];if(actual.name!==t[1])throw Error("Synthetic tenant ID already occupied");}
 for(const [id,sub,name,tenant,role] of users){
  await db.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'https://accounts.google.com',$2,$3) ON CONFLICT(id) DO NOTHING",[id,sub,name]);
  const actual=(await db.query("SELECT issuer,subject FROM users WHERE id=$1",[id])).rows[0];if(actual.issuer!=="https://accounts.google.com"||actual.subject!==sub)throw Error("Seed identity mismatch; no implicit relinking");
  await db.query("INSERT INTO memberships VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[tenant,id,role]);
 }
 for(const s of catalog){
  await db.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,id) DO NOTHING",[s.tenant,s.id,s.code,s.name,s.price]);
  await db.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,$3) ON CONFLICT(tenant_id,sku_id) DO NOTHING",[s.tenant,s.id,s.stock]);
 }
 await db.query("COMMIT");console.log("Synthetic tenants, catalog and allowlisted memberships provisioned without resetting stock.");
}catch(e){await db.query("ROLLBACK");throw e;}finally{db.release();await pool.end();}
