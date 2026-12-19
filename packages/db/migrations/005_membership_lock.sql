BEGIN;
-- Permit the runtime to take membership row locks without granting user/role update privileges.
DO $migration$
DECLARE ns text := current_schema();
BEGIN
 EXECUTE format($definition$
  CREATE FUNCTION %I.lock_active_membership(t uuid, actor uuid)
  RETURNS TABLE(role text) LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $body$
   SELECT m.role FROM %I.memberships m JOIN %I.users u ON u.id=m.user_id
   WHERE m.tenant_id=t AND m.user_id=actor AND u.active
   FOR SHARE OF m,u
  $body$
 $definition$,ns,ns,ns);
 EXECUTE format('REVOKE ALL ON FUNCTION %I.lock_active_membership(uuid,uuid) FROM PUBLIC',ns);
END
$migration$;
COMMIT;
