import { MobileUtsError } from './uts-error';
import { exchangeHomeWidgetGrant } from './uts-protocol';
import { nativeWidgetKeySchema } from './uts-record-schema';
import { requireMobileGrantOwner } from './uts-session';

export function widgetGrantOwner(userId: string, epoch: number): string | undefined {
  return nativeWidgetKeySchema.safeParse(requireMobileGrantOwner(userId, epoch).key).data;
}

export function issueMobileWidgetGrant(
  context: { userId: string; organizationId: string | null },
  epoch: number,
  key: string
) {
  const session = requireMobileGrantOwner(context.userId, epoch);
  if (nativeWidgetKeySchema.safeParse(session.key).data !== key) {
    throw new MobileUtsError('superseded');
  }
  return exchangeHomeWidgetGrant({
    ...context,
    key,
    parentRefresh: session.refreshToken,
    parentGrantId: session.subject.grantId,
  });
}
