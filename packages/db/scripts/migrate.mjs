import {readFile} from "node:fs/promises";
import pg from "pg";
if(!process.env.DATABASE_URL)throw Error("DATABASE_URL required");
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
try {await pool.query(await readFile(new URL("../migrations/001_orders_stock.sql",import.meta.url),"utf8"));console.log("001_orders_stock applied");}finally{await pool.end();}
