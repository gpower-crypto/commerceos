import {createHash} from "node:crypto";
import {Id} from "../../contracts/src/index.js";
import {DomainError} from "../../domain/src/errors.js";
export function binding(tenant:string,resource:string,filters:Record<string,unknown>){
 return createHash("sha256").update(JSON.stringify([tenant,resource,Object.entries(filters).filter(([k,v])=>k!=="cursor"&&k!=="limit"&&v!==undefined).sort(([a],[b])=>a.localeCompare(b))])).digest("hex");
}
export function cursor(value:string|undefined,scope:string,kind:"time"|"text"):{key:string;id:string}|null{
 if(!value)return null;
 try{
  if(!/^[A-Za-z0-9_-]+$/.test(value))throw Error();
  const raw=Buffer.from(value,"base64url");if(raw.toString("base64url")!==value)throw Error();
  const v:unknown=JSON.parse(raw.toString("utf8"));
  if(!Array.isArray(v)||v.length!==4||v[0]!==1||v[1]!==scope||typeof v[2]!=="string"||!Id.safeParse(v[3]).success)throw Error();
  if(kind==="time"&&(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(v[2])||!Number.isFinite(Date.parse(v[2]))))throw Error();
  if(kind==="text"&&(!v[2]||v[2].length>500))throw Error();
  return {key:v[2],id:v[3]};
 }catch{throw new DomainError("INVALID_CURSOR");}
}
export function page<T extends {cursor_key:string;id:string}>(rows:T[],limit:number,scope:string){
 const items=rows.slice(0,limit),last=items.at(-1);
 return {items,nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify([1,scope,last.cursor_key,last.id])).toString("base64url"):null};
}
// Preserve full PostgreSQL microsecond precision; JS Date alone truncates cursor keys.
export const timeKey=(column:string)=>"to_char("+column+" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')";
