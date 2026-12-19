import Link from 'next/link';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { AuthErrorNotification } from '@/components/auth/AuthErrorNotification';
import { SsoAccountMismatchNotice } from '@/components/auth/SsoAccountMismatchNotice';
import { Button } from '@/components/ui/button';
import { FIRST_TOPUP_BONUS_AMOUNT } from '@kilocode/web-shared/lib/constants';
import type { SsoAccountMismatch } from '@/lib/auth/sso-account-mismatch';

type GetStartedPageProps = {
  title: string;
  callbackPath: string;
  searchParams: Record<string, string>;
  error?: string;
  signUpText?: string;
  accountMismatch?: SsoAccountMismatch & { currentUserId?: string };
  utsSignUpPath: string;
};

const DEFAULT_SIGN_UP_TEXT =
  FIRST_TOPUP_BONUS_AMOUNT > 0
    ? `After you sign up, you can directly get started with free models, or top up, and get
            another $${FIRST_TOPUP_BONUS_AMOUNT} of AI model usage credits to try the most advanced models.`
    : 'After you sign up, you can directly get started with free models, or top up to try the most advanced AI models.';

export function GetStartedPage({
  title,
  callbackPath,
  searchParams,
  error,
  signUpText = DEFAULT_SIGN_UP_TEXT,
  accountMismatch,
  utsSignUpPath,
}: GetStartedPageProps) {
  const searchParamsWithCallback = { ...searchParams, callbackPath };

  return (
    <AuthPageLayout>
      <div className="mx-auto mt-4 flex w-full max-w-sm flex-col items-center text-center">
        {accountMismatch ? (
          <SsoAccountMismatchNotice
            mismatch={accountMismatch}
            searchParams={searchParamsWithCallback}
            expectedUserId={accountMismatch.currentUserId}
          />
        ) : (
          <>
            {error !== undefined && <AuthErrorNotification error={error} />}
            <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight">{title}</h1>
            <p className="text-muted-foreground mb-6 text-sm">{signUpText}</p>
            <Button asChild>
              <Link href={utsSignUpPath}>Create your account</Link>
            </Button>
          </>
        )}
      </div>
    </AuthPageLayout>
  );
}
