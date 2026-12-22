import pg from "pg";
export function createPool(connectionString:string,options?:string){return new pg.Pool({connectionString,...(options?{options}:{})});}
