import 'server-only';
import { headers } from 'next/headers';
import { TRPCError } from '@trpc/server';
import type { ClawBrowserGrantTarget } from '@kilocode/uts-contracts';
import {
  admitClawBrowserGrant,
  browserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  getActiveInstance,
  getActiveOrgInstance,
  isInstanceKeyed,
  type ActiveKiloClawInstance,
} from './instance-registry';

export async function requireClawBrowserGrant(
  actor: string,
  instance: ActiveKiloClawInstance,
  org: string | null,
  scope: ClawBrowserGrantTarget['scope']
): Promise<void> {
  if (process.env.KILOCLAW_BROWSER_READ_GRANTS !== 'on') return;
  if (instance.userId !== actor || instance.organizationId !== org || !isInstanceKeyed(instance)) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  if (org !== null) await ensureMemberOrganizationAccess({ id: actor }, org);
  const setup = browserSessionSetup(process.env, undefined, 'existing');
  if (!setup) throw new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
  const result = await admitClawBrowserGrant(setup, (await headers()).get('cookie'), actor, {
    scope,
    claw_instance: instance.id,
    ...(org === null ? {} : { org }),
  });
  if (result !== 'admitted') {
    throw new TRPCError({ code: result === 'unavailable' ? 'SERVICE_UNAVAILABLE' : 'FORBIDDEN' });
  }
  if (org !== null) await ensureMemberOrganizationAccess({ id: actor }, org);
  const live =
    org === null ? await getActiveInstance(actor) : await getActiveOrgInstance(actor, org);
  if (live?.id !== instance.id || live.organizationId !== org || !isInstanceKeyed(live)) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
}
