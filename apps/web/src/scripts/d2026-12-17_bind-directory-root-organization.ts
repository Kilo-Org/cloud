/**
 * One-off: bind a WorkOS directory to the existing root organization whose
 * `dsync.activated` the scim-sync Worker never applied.
 *
 * A directory activated before the Worker started reading the Events API has no
 * retained `dsync.activated`, so no organization carries its `directory_id`, and
 * every group, user, and membership event for it fails with
 * `directory_not_found`. This writes the binding that event would have written
 * for an organization already linked to the WorkOS organization through SSO
 * (`external_org_id`), which is `directory_id` alone, and also records
 * `directory_adopted_at`: the organization predates the directory, so a later
 * `dsync.deleted` must release its bindings instead of soft-deleting it.
 *
 * The update is guarded on the target being a live, unparented root carrying
 * the given `external_org_id` and no `directory_id`, with no other live
 * organization holding the directory, re-checked under the hierarchy lock.
 * A root already bound to this directory is reported and left untouched.
 *
 * Usage, dry run first then --execute:
 *   pnpm --filter web script src/scripts/d2026-12-17_bind-directory-root-organization.ts \
 *     --organization-id=<uuid> --directory-id=directory_<id> --workos-organization-id=org_<id>
 *   ... --execute --yes
 *
 * Prints counts, flags, and the database host only: no ids or names.
 *
 * Requires POSTGRES_SCRIPT_URL.
 */

import '../lib/load-env';

import {
  closeAllDrizzleConnections,
  db,
  primaryDatabaseHost,
  type DrizzleConnection,
} from '@kilocode/web-shared/lib/drizzle';
import { lockOrganizationHierarchyMutations } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { organizations } from '@kilocode/db/schema';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { cliConfirm } from './lib/cli-confirm';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKOS_ULID = '[0-9A-HJKMNP-TV-Z]{26}';
const DIRECTORY_ID = new RegExp(`^directory_${WORKOS_ULID}$`);
const WORKOS_ORGANIZATION_ID = new RegExp(`^org_${WORKOS_ULID}$`);

type Args = {
  execute: boolean;
  yes: boolean;
  organizationId: string;
  directoryId: string;
  workOsOrganizationId: string;
};

function parseArgs(): Args {
  let execute = false;
  let yes = false;
  const values = new Map<string, string>();
  const patterns: Record<string, RegExp> = {
    '--organization-id': UUID,
    '--directory-id': DIRECTORY_ID,
    '--workos-organization-id': WORKOS_ORGANIZATION_ID,
  };

  for (const arg of process.argv.slice(2)) {
    if (arg === '--execute') {
      execute = true;
      continue;
    }
    if (arg === '--yes') {
      yes = true;
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const pattern = patterns[name];
    if (pattern === undefined || equals === -1) throw new Error(`Unknown argument: ${name}`);
    const value = arg.slice(equals + 1);
    if (!pattern.test(value)) throw new Error(`Invalid ${name}`);
    if (values.has(name)) throw new Error(`Duplicate ${name}`);
    values.set(name, value);
  }

  const required = (name: string) => {
    const value = values.get(name);
    if (value === undefined) throw new Error(`Missing required ${name}`);
    return value;
  };

  return {
    execute,
    yes,
    organizationId: required('--organization-id'),
    directoryId: required('--directory-id'),
    workOsOrganizationId: required('--workos-organization-id'),
  };
}

type BindingState = {
  eligible: boolean;
  alreadyBound: boolean;
  otherBoundOrganizations: number;
};

async function readBindingState(executor: DrizzleConnection, args: Args): Promise<BindingState> {
  const [target] = await executor
    .select({
      directoryId: organizations.directory_id,
      externalOrgId: organizations.external_org_id,
      parentOrganizationId: organizations.parent_organization_id,
      deletedAt: organizations.deleted_at,
    })
    .from(organizations)
    .where(eq(organizations.id, args.organizationId));

  const [others] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(organizations)
    .where(
      and(
        eq(organizations.directory_id, args.directoryId),
        isNull(organizations.deleted_at),
        ne(organizations.id, args.organizationId)
      )
    );

  const liveRoot =
    target !== undefined &&
    target.deletedAt === null &&
    target.parentOrganizationId === null &&
    target.externalOrgId === args.workOsOrganizationId;
  const otherBoundOrganizations = Number(others?.count ?? 0);

  return {
    eligible: liveRoot && target.directoryId === null && otherBoundOrganizations === 0,
    alreadyBound: liveRoot && target.directoryId === args.directoryId,
    otherBoundOrganizations,
  };
}

function printState(state: BindingState) {
  console.log(`Target root eligible: ${state.eligible ? 'yes' : 'no'}`);
  console.log(`Target root already bound: ${state.alreadyBound ? 'yes' : 'no'}`);
  console.log(`Other organizations bound to directory: ${state.otherBoundOrganizations}`);
}

async function main() {
  const args = parseArgs();

  console.log(`Database host: ${primaryDatabaseHost()}`);
  console.log(`Mode: ${args.execute ? 'execute' : 'dry run'}`);

  if (!args.execute) {
    printState(await readBindingState(db, args));
    return;
  }

  if (!args.yes) {
    const preview = await readBindingState(db, args);
    printState(preview);
    if (!(await cliConfirm('Bind the directory to the target root organization?'))) {
      return;
    }
  }

  const outcome = await db.transaction(async tx => {
    await lockOrganizationHierarchyMutations(tx, [args.organizationId]);
    const state = await readBindingState(tx, args);
    if (state.alreadyBound) return { state, updated: 0 };
    if (!state.eligible) {
      throw new Error('Target root is not eligible for the directory binding');
    }

    const updated = await tx
      .update(organizations)
      .set({
        directory_id: args.directoryId,
        directory_adopted_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(organizations.id, args.organizationId),
          isNull(organizations.deleted_at),
          isNull(organizations.parent_organization_id),
          eq(organizations.external_org_id, args.workOsOrganizationId),
          isNull(organizations.directory_id)
        )
      );
    if (updated.rowCount !== 1) {
      throw new Error(`Expected to bind exactly 1 organization, bound ${updated.rowCount ?? 0}`);
    }
    return { state, updated: 1 };
  });

  if (args.yes) printState(outcome.state);
  console.log(`Updated: ${outcome.updated}`);
}

main()
  .catch(error => {
    console.error('Bind failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeAllDrizzleConnections();
  });
