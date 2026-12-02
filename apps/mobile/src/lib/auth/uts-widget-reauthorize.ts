import { chainSave } from '@/lib/hooks/save-chain';
import { MobileUtsError } from './uts-error';
import { readRecord, writeRecord } from './uts-grant-store';
import { authorizeMobile, discardMobileSession } from './uts-login';
import { nativeWidgetKeySchema } from './uts-record-schema';
import { publishMobileGrant, requireMobileGrantOwner } from './uts-session';

export async function reauthorizeMobileWidget(
  userId: string,
  epoch: number,
  signal: AbortSignal
): Promise<boolean> {
  const incumbent = requireMobileGrantOwner(userId, epoch);
  if (nativeWidgetKeySchema.safeParse(incumbent.key).success) {
    return false;
  }
  const candidate = await authorizeMobile(signal, { requireWidget: true });
  if (candidate === null) {
    return false;
  }

  try {
    if (candidate.subject.userId !== userId) {
      throw new MobileUtsError('account_mismatch');
    }
    if (!nativeWidgetKeySchema.safeParse(candidate.key).success) {
      throw new MobileUtsError('widget_signer_unavailable');
    }
    await chainSave('auth-transition', async () => {
      const record = await readRecord();
      if (
        signal.aborted ||
        requireMobileGrantOwner(userId, epoch) !== incumbent ||
        record?.kind !== 'grant' ||
        (record.boundUserId !== undefined && record.boundUserId !== userId) ||
        record.key !== incumbent.key ||
        record.refreshToken !== incumbent.refreshToken
      ) {
        throw new MobileUtsError('superseded');
      }
      await writeRecord({
        ...record,
        key: candidate.key,
        refreshToken: candidate.refreshToken,
        boundUserId: userId,
      });
      publishMobileGrant(candidate, epoch);
    });
  } catch (error) {
    await discardMobileSession(candidate);
    throw error;
  }
  void discardMobileSession(incumbent);
  return true;
}
