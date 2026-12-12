import 'server-only';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
  type MintFromRequestSessionOutcome,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type { AccountTokenTarget } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';

export type StaffBrowserContext = {
  user: { id: string };
  headersList?: Headers;
  webSessionId?: string;
  utsBrowserSession?: RequestSessionMintSession;
};

export type StaffCredentials = { readonly workloadToken: string; readonly staffToken: string };

type StaffMintFailure = Exclude<MintFromRequestSessionOutcome, { kind: 'issued' }>;

export async function mintStaffCredentials(
  ctx: StaffBrowserContext | undefined,
  target: AccountTokenTarget,
  options: {
    mintWorkload: () => Promise<string>;
    notConfigured: () => Error;
    unavailable: () => Error;
    mapFailure: (failure: StaffMintFailure) => Error;
  }
): Promise<StaffCredentials> {
  const session = ctx?.utsBrowserSession;
  const webSessionId = ctx?.webSessionId;
  if (
    !ctx ||
    !webSessionId ||
    !session ||
    session.generation === null ||
    session.reservationLive ||
    ctx.headersList?.has('authorization')
  ) {
    throw options.mapFailure({ kind: 'invalid_session' });
  }
  const setup = existingBrowserSessionSetup();
  if (setup === null) throw options.notConfigured();

  const mintStaff = () =>
    mintFromRequestSession({
      session,
      userId: ctx.user.id,
      webSessionId,
      setup,
      target,
      requireSessionDeadline: true,
    });
  if (target.confirmationCode !== undefined) {
    // Do not spend a single-use code before the other credential is ready.
    let workloadToken: string;
    try {
      workloadToken = await options.mintWorkload();
    } catch {
      throw options.unavailable();
    }
    const staff = await mintStaff().catch(() => {
      throw options.unavailable();
    });
    if (staff.kind !== 'issued') throw options.mapFailure(staff);
    return { workloadToken, staffToken: staff.token };
  }

  const [workload, staff] = await Promise.allSettled([options.mintWorkload(), mintStaff()]);
  if (staff.status === 'rejected') throw options.unavailable();
  if (staff.value.kind !== 'issued') throw options.mapFailure(staff.value);
  if (workload.status === 'rejected') throw options.unavailable();
  return { workloadToken: workload.value, staffToken: staff.value.token };
}
