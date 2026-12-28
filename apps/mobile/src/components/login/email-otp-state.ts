import { EMAIL_VERIFICATION_CODE_PATTERN } from '@kilocode/app-shared/auth';
import { type BusyAction } from '@/lib/auth/use-native-auth';
import { foldDecimalDigits } from '@/lib/format';

export function canSubmitEmailCode(code: string, busy?: BusyAction): boolean {
  return busy === undefined && EMAIL_VERIFICATION_CODE_PATTERN.test(foldDecimalDigits(code));
}
