import type {Pool} from "pg";
export type OperationalStatus={dueJobs:number;oldestDueSeconds:number;unknownOperations:number;oldestUnknownSeconds:number;quarantinedJobs:number;alerts:string[]};
export async function operationalStatus(pool:Pool):Promise<OperationalStatus>{
 const q=await pool.query<{due_jobs:number;oldest_due_seconds:number;unknown_operations:number;oldest_unknown_seconds:number;quarantined_jobs:number}>(`
 SELECT
 (SELECT count(*)::int FROM jobs WHERE (state='QUEUED' AND next_run_at<=clock_timestamp()) OR (state='LEASED' AND lease_until<=clock_timestamp())) AS due_jobs,
 (SELECT COALESCE(GREATEST(0,extract(epoch FROM clock_timestamp()-min(CASE WHEN state='LEASED' THEN lease_until ELSE next_run_at END))),0)::int FROM jobs WHERE (state='QUEUED' AND next_run_at<=clock_timestamp()) OR (state='LEASED' AND lease_until<=clock_timestamp())) AS oldest_due_seconds,
 (SELECT count(*)::int FROM operations WHERE state='UNKNOWN') AS unknown_operations,
 (SELECT COALESCE(GREATEST(0,extract(epoch FROM clock_timestamp()-min(first_possible_submit_at))),0)::int FROM operations WHERE state='UNKNOWN') AS oldest_unknown_seconds,
 (SELECT count(*)::int FROM jobs WHERE state='QUARANTINED') AS quarantined_jobs`);
 const r=q.rows[0]!,alerts:string[]=[];
 if(r.oldest_due_seconds>300)alerts.push("WORKER_LAG");
 if(r.oldest_unknown_seconds>600)alerts.push("AGED_UNCERTAINTY");
 if(r.quarantined_jobs>0)alerts.push("QUARANTINED_WORK");
 return {dueJobs:r.due_jobs,oldestDueSeconds:r.oldest_due_seconds,unknownOperations:r.unknown_operations,oldestUnknownSeconds:r.oldest_unknown_seconds,quarantinedJobs:r.quarantined_jobs,alerts};
}
