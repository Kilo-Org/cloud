import type pg from 'pg';
import { z } from 'zod';

/**
 * The deploy-time check for roles outside the UTS role matrix (README, "Platform roles").
 *
 * * It lists the members of `pg_read_all_data`, `pg_write_all_data` and `pg_maintain`, which can
 *   read, write or maintain every table in the database, hashes and emails included.
 * * It confirms that the Supabase API roles (`anon`, `authenticated`, `service_role`) hold no
 *   privilege on the identity-store schemas or anything in them, whether granted directly,
 *   through PUBLIC or through a role they inherit. It checks every role a platform role can
 *   become the same way: one it can switch to with `SET ROLE` (a membership with `SET TRUE,
 *   INHERIT FALSE` passes on no privilege until the session switches), and one it holds ADMIN
 *   OPTION on, which it can grant to itself. A role that does not exist holds nothing.
 * * It confirms that no attached partition of `uts.audit_events` grants anything beyond its
 *   owner: every reader reaches the audit rows through the parent's grants, and a grant on one
 *   partition would bypass them.
 */

export const PLATFORM_ROLES = ['anon', 'authenticated', 'service_role'] as const;

export const IDENTITY_STORE_SCHEMAS = ['uts', 'uts_read', 'uts_migrations'] as const;

/** `pg_maintain` exists from PostgreSQL 17; on an older server it is simply absent. */
export const PREDEFINED_DATA_ROLES = [
  'pg_read_all_data',
  'pg_write_all_data',
  'pg_maintain',
] as const;

const DataRoleMemberSchema = z.strictObject({ role: z.string(), member: z.string() });
export type DataRoleMember = z.output<typeof DataRoleMemberSchema>;

const PlatformRoleFindingSchema = z.strictObject({ role: z.string(), privilege: z.string() });
export type PlatformRoleFinding = z.output<typeof PlatformRoleFindingSchema>;

const AuditPartitionGrantSchema = z.strictObject({
  partition: z.string(),
  grantee: z.string(),
  privilege: z.string(),
});
export type AuditPartitionGrant = z.output<typeof AuditPartitionGrantSchema>;

const AuditPartitionOwnerSchema = z.strictObject({
  partition: z.string(),
  owner: z.string(),
});
export type AuditPartitionOwner = z.output<typeof AuditPartitionOwnerSchema>;

const PresentRoleSchema = z.strictObject({ role: z.string() });

export type PlatformAccessReport = {
  dataRoleMembers: DataRoleMember[];
  /** Platform roles that exist on this server. */
  presentRoles: string[];
  /** Every privilege a platform role holds on the identity store; empty when the check passes. */
  findings: PlatformRoleFinding[];
  /** Every grant an audit partition holds beyond its owner; empty when the check passes. */
  auditPartitionGrants: AuditPartitionGrant[];
  /** Every audit partition not owned by the audit_events owner; empty when the check passes. */
  auditPartitionOwners: AuditPartitionOwner[];
};

const DATA_ROLE_MEMBERS = `
  SELECT target.rolname::text AS role, member.rolname::text AS member
  FROM pg_auth_members AS membership
  JOIN pg_roles AS target ON target.oid = membership.roleid
  JOIN pg_roles AS member ON member.oid = membership.member
  WHERE target.rolname = ANY ($1::text[])
  ORDER BY 1, 2`;

const PRESENT_ROLES = `
  SELECT rolname::text AS role FROM pg_roles WHERE rolname = ANY ($1::text[]) ORDER BY 1`;

// The has_*_privilege functions count direct grants, PUBLIC grants, inherited roles and the
// predefined data roles alike. `pg_has_role(..., 'SET')` is true for the role itself and for every
// role it can switch to through a chain of memberships with the SET option; ADMIN OPTION on a role
// (held directly or through an inherited role) lets a role grant that role to itself, so the walk
// follows it too. A privilege that the platform role holds itself is reported once, without the
// role it could also switch to. `MAINTAIN` exists from PostgreSQL 17 and is asked only there.
const FINDINGS = `
  WITH RECURSIVE platform AS (
    SELECT oid, rolname::text AS role FROM pg_roles WHERE rolname = ANY ($1::text[])
  ),
  walk(role, oid) AS (
    SELECT role, oid FROM platform
    UNION
    SELECT walk.role, target.oid
    FROM walk
    JOIN pg_roles AS target
      ON pg_has_role(walk.oid, target.oid, 'SET')
      OR EXISTS (
        SELECT 1 FROM pg_auth_members AS grant_option
        WHERE grant_option.roleid = target.oid
          AND grant_option.admin_option
          AND pg_has_role(walk.oid, grant_option.member, 'USAGE')
      )
  ),
  reachable AS (
    SELECT walk.role, walk.oid, target.rolname::text AS via, walk.oid = platform.oid AS own
    FROM walk
    JOIN platform ON platform.role = walk.role
    JOIN pg_roles AS target ON target.oid = walk.oid
  ),
  schemas AS (
    SELECT oid, nspname::text AS name FROM pg_namespace WHERE nspname = ANY ($2::text[])
  ),
  held AS (
    SELECT reachable.role, reachable.via, reachable.own, finding.privilege
    FROM reachable
    CROSS JOIN LATERAL (
      SELECT 'member of ' || data_role.rolname AS privilege
      FROM pg_roles AS data_role
      WHERE data_role.rolname = ANY ($3::text[])
        AND pg_has_role(reachable.oid, data_role.oid, 'USAGE')
      UNION ALL
      SELECT privilege || ' on schema ' || schemas.name
      FROM schemas CROSS JOIN unnest(ARRAY['USAGE', 'CREATE']) AS privilege
      WHERE has_schema_privilege(reachable.oid, schemas.oid, privilege)
      UNION ALL
      SELECT privilege || ' on ' || schemas.name || '.' || class.relname
      FROM pg_class AS class
      JOIN schemas ON schemas.oid = class.relnamespace
      CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES',
                              'TRIGGER']
        || CASE WHEN current_setting('server_version_num')::integer >= 170000
             THEN ARRAY['MAINTAIN'] ELSE ARRAY[]::text[] END) AS privilege
      WHERE class.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND (has_table_privilege(reachable.oid, class.oid, privilege)
          OR (privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
            AND has_any_column_privilege(reachable.oid, class.oid, privilege)))
      UNION ALL
      SELECT privilege || ' on sequence ' || schemas.name || '.' || class.relname
      FROM pg_class AS class
      JOIN schemas ON schemas.oid = class.relnamespace
      CROSS JOIN unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS privilege
      WHERE class.relkind = 'S' AND has_sequence_privilege(reachable.oid, class.oid, privilege)
      UNION ALL
      SELECT 'EXECUTE on ' || procedure.oid::regprocedure::text
      FROM pg_proc AS procedure
      JOIN schemas ON schemas.oid = procedure.pronamespace
      WHERE has_function_privilege(reachable.oid, procedure.oid, 'EXECUTE')
    ) AS finding
  )
  SELECT role, privilege || CASE WHEN own THEN '' ELSE ' through SET ROLE ' || via END AS privilege
  FROM (
    SELECT DISTINCT ON (role, privilege) role, privilege, via, own
    FROM held
    ORDER BY role, privilege, own DESC, via
  ) AS first_path
  ORDER BY 1, 2`;

// An ACL left NULL holds the owner's default privileges only, so it explodes to nothing. The
// recursive walk covers the whole partition descendant tree (sub-partitions included), and both
// table and column ACLs are read at every level, not only on direct children of `audit_events`.
// A partition owned by anyone other than the partitioned table's owner holds its owner's
// default privileges invisibly to the grant walk above (a NULL ACL explodes to nothing), so
// owner mismatch is its own finding over the same descendant tree. Both findings come from one
// walk of that tree.
const AUDIT_PARTITION_ACCESS = `
  WITH RECURSIVE descendants AS (
    SELECT child.oid
    FROM pg_inherits
    JOIN pg_class AS parent ON parent.oid = pg_inherits.inhparent
    JOIN pg_namespace AS ns ON ns.oid = parent.relnamespace
    JOIN pg_class AS child ON child.oid = pg_inherits.inhrelid
    WHERE ns.nspname = 'uts'
      AND parent.relname = 'audit_events'
    UNION
    SELECT child.oid
    FROM pg_inherits
    JOIN descendants AS ancestor ON ancestor.oid = pg_inherits.inhparent
    JOIN pg_class AS child ON child.oid = pg_inherits.inhrelid
  ),
  grants AS (
    SELECT 'grant'::text AS kind,
      child.relname::text AS partition,
      CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee)::text END AS grantee,
      acl.privilege_type::text AS privilege,
      NULL::text AS owner
    FROM descendants
    JOIN pg_class AS child ON child.oid = descendants.oid
    CROSS JOIN LATERAL aclexplode(child.relacl) AS acl
    WHERE acl.grantee <> child.relowner
    UNION
    SELECT 'grant'::text AS kind,
      child.relname::text AS partition,
      CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee)::text END AS grantee,
      (acl.privilege_type || ' (' || att.attname || ')')::text AS privilege,
      NULL::text AS owner
    FROM descendants
    JOIN pg_class AS child ON child.oid = descendants.oid
    JOIN pg_attribute AS att ON att.attrelid = child.oid AND att.attnum > 0 AND NOT att.attisdropped
    CROSS JOIN LATERAL aclexplode(att.attacl) AS acl
    WHERE acl.grantee <> child.relowner
  ),
  owners AS (
    SELECT 'owner'::text AS kind,
      child.relname::text AS partition,
      NULL::text AS grantee,
      NULL::text AS privilege,
      pg_get_userbyid(child.relowner)::text AS owner
    FROM descendants
    JOIN pg_class AS child ON child.oid = descendants.oid
    JOIN pg_class AS parent ON parent.relname = 'audit_events'
    JOIN pg_namespace AS ns ON ns.oid = parent.relnamespace AND ns.nspname = 'uts'
    WHERE child.relowner <> parent.relowner
  ),
  entries AS (
    SELECT * FROM grants
    UNION ALL
    SELECT * FROM owners
  )
  SELECT CASE kind
    WHEN 'grant' THEN jsonb_build_object(
      'kind', 'grant',
      'partition', partition,
      'grantee', grantee,
      'privilege', privilege
    )
    ELSE jsonb_build_object(
      'kind', 'owner',
      'partition', partition,
      'owner', owner
    )
  END AS entry
  FROM entries
  ORDER BY entries.partition, entries.grantee, entries.privilege, entries.owner`;

const AuditPartitionEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('grant'),
    partition: z.string(),
    grantee: z.string(),
    privilege: z.string(),
  }),
  z.strictObject({
    kind: z.literal('owner'),
    partition: z.string(),
    owner: z.string(),
  }),
]);

export async function checkPlatformAccess(client: pg.Client): Promise<PlatformAccessReport> {
  const members = await client.query(DATA_ROLE_MEMBERS, [PREDEFINED_DATA_ROLES]);
  const present = await client.query(PRESENT_ROLES, [PLATFORM_ROLES]);
  const findings = await client.query(FINDINGS, [
    PLATFORM_ROLES,
    IDENTITY_STORE_SCHEMAS,
    PREDEFINED_DATA_ROLES,
  ]);
  const partitionAccess = await client.query(AUDIT_PARTITION_ACCESS);
  const entries = z
    .array(z.strictObject({ entry: AuditPartitionEntrySchema }))
    .parse(partitionAccess.rows)
    .map(row => row.entry);
  return {
    dataRoleMembers: z.array(DataRoleMemberSchema).parse(members.rows),
    presentRoles: z
      .array(PresentRoleSchema)
      .parse(present.rows)
      .map(row => row.role),
    findings: z.array(PlatformRoleFindingSchema).parse(findings.rows),
    auditPartitionGrants: entries
      .filter(entry => entry.kind === 'grant')
      .map(({ partition, grantee, privilege }) =>
        AuditPartitionGrantSchema.parse({ partition, grantee, privilege })
      ),
    auditPartitionOwners: entries
      .filter(entry => entry.kind === 'owner')
      .map(({ partition, owner }) => AuditPartitionOwnerSchema.parse({ partition, owner })),
  };
}
