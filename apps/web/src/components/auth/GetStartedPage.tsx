import Link from 'next/link';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { AuthErrorNotification } from '@/components/auth/AuthErrorNotification';
import { SignInForm } from '@/components/auth/SignInForm';
import { SsoAccountMismatchNotice } from '@/components/auth/SsoAccountMismatchNotice';
import { Button } from '@/components/ui/button';
import { allow_fake_login, FIRST_TOPUP_BONUS_AMOUNT } from '@kilocode/web-shared/lib/constants';
import { CLAUDE_SIGN_IN_CLIENT_ID } from '@kilocode/web-shared/lib/auth/claude/config';
import type { SsoAccountMismatch } from '@/lib/auth/sso-account-mismatch';

type GetStartedPageProps = {
  title: string;
  callbackPath: string;
  searchParams: Record<string, string>;
  error?: string;
  signUpText?: string;
  accountMismatch?: SsoAccountMismatch & { currentUserId?: string };
  /**
   * The UTS sign-up entry, set by the server page where the deployment serves UTS browser
   * sign-in. Without it the page keeps the NextAuth create form of the fallback surface.
   */
  utsSignUpPath?: string;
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

  if (utsSignUpPath === undefined) {
    return (
      <AuthPageLayout>
        <div className="mt-4 flex flex-col items-center">
          <SignInForm
            searchParams={searchParamsWithCallback}
            error={error}
            isSignUp={true}
            allowFakeLogin={allow_fake_login}
            title={title}
            accountMismatch={accountMismatch}
            subtitle={signUpText}
            claudeSignInConfigured={Boolean(CLAUDE_SIGN_IN_CLIENT_ID)}
          />
        </div>
      </AuthPageLayout>
    );
  }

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
