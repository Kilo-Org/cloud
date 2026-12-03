import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ComponentProps, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  guidedMigrationEnvironment,
  guidedFlowIdSchema,
  guidedPagePath,
  guidedPreviousSignInPath,
  MOVE_ACCOUNT_PATH,
  GUIDED_SIGNUP_PATH,
} from '@/lib/auth/guided-migration-config';
import { getGuidedMigrationScreen } from '@/lib/auth/guided-migration';
import { isEmailSignupDisabled } from '@/lib/auth/email-signup-switch';
import { ChooseMethodButton } from './actions';
import { Guidance as GuidedLayout } from './guidance';
import { GuidedPasskeyProof } from './passkey-proof';
const providerNames = {
  anaconda: 'Anaconda',
  anthropic: 'Claude',
  apple: 'Apple',
  gitlab: 'GitLab',
  linkedin: 'LinkedIn',
  openai: 'ChatGPT',
  workos: 'company sign-in',
};
const actionPath = '/api/auth/guided-migration';
const support = 'https://kilo.ai/support';

function ActionLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild>
      <Link href={href}>{children}</Link>
    </Button>
  );
}

function Action({
  action,
  children,
  selection,
  endpoint,
}: {
  action: string;
  children: ReactNode;
  selection?: string;
  endpoint: string;
}) {
  return (
    <form action={endpoint} method="post" className="flex flex-col gap-3">
      {selection && <input type="hidden" name="selection" value={selection} />}
      <Button type="submit" name="action" value={action}>
        {children}
      </Button>
    </form>
  );
}

export default async function MoveAccountPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string; flow?: string }>;
}) {
  const environment = guidedMigrationEnvironment();
  if (environment === null) notFound();
  const { result, flow } = await searchParams;
  const flowId = guidedFlowIdSchema.safeParse(flow).data;
  const endpoint = guidedPagePath(actionPath, flowId);
  const previous = guidedPreviousSignInPath(flowId);
  const screen = await getGuidedMigrationScreen(flowId);
  const Guidance = ({ children, ...props }: ComponentProps<typeof GuidedLayout>) => (
    <GuidedLayout {...props}>
      {children}
      {screen.skipDestination && (
        <Link href={screen.skipDestination} className="underline">
          Continue without moving now
        </Link>
      )}
    </GuidedLayout>
  );
  const submit = (name: string, children: ReactNode, selection?: string) => (
    <Action endpoint={endpoint} action={name} selection={selection}>
      {children}
    </Action>
  );
  if (result === 'company-help' || screen.kind === 'company-help') {
    return (
      <Guidance
        title="Your company needs to finish setup."
        message="We couldn't finish moving your account through company sign-in. Ask your organization admin to check its sign-in connection."
      >
        <ActionLink href={support}>Get setup help</ActionLink>
      </Guidance>
    );
  }
  if (result === 'another-method') {
    return (
      <Guidance
        title="Try another sign-in method."
        message="We couldn't confirm this sign-in. Use another method already connected to your account or get help."
      >
        {screen.kind === 'previous' ? (
          <ActionLink href={previous}>Choose a method</ActionLink>
        ) : (
          <ChooseMethodButton href={previous}>Choose a method</ChooseMethodButton>
        )}
        <Link href={support} className="underline">
          Get sign-in help
        </Link>
      </Guidance>
    );
  }
  if (result === 'settling' || screen.kind === 'settling' || screen.kind === 'unavailable') {
    return (
      <Guidance
        title="Move is taking longer."
        message="Your account hasn't changed. Try again in a moment to finish moving your sign-in."
      >
        {submit('retry', 'Try again')}
      </Guidance>
    );
  }
  if (result === 'failed' || result === 'conflict') {
    return (
      <Guidance
        title="Reconnect didn't finish."
        message="This sign-in method wasn't changed. You can try again or use another method."
      >
        {result === 'conflict' ? (
          <ActionLink href={support}>Get sign-in help</ActionLink>
        ) : (
          <ActionLink href={guidedPagePath(MOVE_ACCOUNT_PATH, flowId)}>Try again</ActionLink>
        )}
      </Guidance>
    );
  }
  switch (screen.kind) {
    case 'previous':
      return (
        <Guidance
          title="Finish moving your account."
          message="We're moving to a new sign-in system. Use your previous sign-in method once to move your account."
        >
          <ActionLink href={previous}>Use previous sign-in</ActionLink>
          {/* A new account comes only from a verified email, which needs email sign-ups. */}
          {!isEmailSignupDisabled() && (
            <Link href={guidedPagePath(GUIDED_SIGNUP_PATH, flowId)} className="underline">
              Create an account
            </Link>
          )}
        </Guidance>
      );
    case 'another':
      return (
        <Guidance
          title="Try another sign-in method."
          message="We couldn't confirm this sign-in. Use another method already connected to your account or get help."
        >
          <ChooseMethodButton href={previous}>Choose a method</ChooseMethodButton>
          <Link href={support} className="underline">
            Get sign-in help
          </Link>
        </Guidance>
      );
    case 'company':
      return (
        <Guidance
          title="Continue with company sign-in."
          message="Your organization requires its sign-in page. Continue there to move your account."
        >
          <ChooseMethodButton href={`${previous}${flowId ? '&' : '?'}sso=true`}>
            Continue with SSO
          </ChooseMethodButton>
        </Guidance>
      );
    case 'passkey-proof':
      return (
        <Guidance
          title="Confirm it's you."
          message="Use your passkey to finish moving your sign-in."
        >
          <GuidedPasskeyProof flow={flowId} />
          {screen.canRestartProvider
            ? submit('cancel', 'Try again')
            : screen.companySelection &&
              submit('start', 'Continue with SSO', screen.companySelection)}
        </Guidance>
      );
    case 'passkey':
      return (
        <Guidance
          title="Reconnect your passkey."
          message="We couldn't move this passkey. Confirm it's you to review your passkeys and add one you can use."
        >
          <ActionLink href="/connected-accounts">Review passkeys</ActionLink>
        </Guidance>
      );
    case 'confirm':
      return (
        <Guidance
          title="Confirm your account email."
          message="We're updating sign-in. Confirm the email already on your account so we can move it safely."
        >
          {submit('send', 'Send a code')}
        </Guidance>
      );
    case 'code':
      return (
        <Guidance
          title="Use a sign-in code."
          message="Enter the code we sent to your account email. Didn't get it?"
        >
          {result === 'timed-out' && <p role="alert">That code expired. Send a new one.</p>}
          {result === 'invalid-code' && <p role="alert">We couldn't verify that code.</p>}
          <form action={endpoint} method="post" className="flex flex-col gap-3">
            <label htmlFor="migration-code">Sign-in code</label>
            <Input
              id="migration-code"
              name="code"
              pattern="[0-9]{6}"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
            />
            <Button type="submit" name="action" value="verify">
              Confirm code
            </Button>
          </form>
          {submit('send', 'Resend code')}
        </Guidance>
      );
    case 'reconnect': {
      if (screen.provider === 'workos') {
        return (
          <Guidance
            title="Continue with company sign-in."
            message="Your organization requires its sign-in page. Continue there to move your account."
          >
            {screen.hasAttempt
              ? submit('cancel', 'Try again')
              : submit('start', 'Continue with SSO', screen.selection)}
          </Guidance>
        );
      }
      const provider = providerNames[screen.provider];
      const action = `Reconnect ${provider}`;
      const multiple = screen.otherPending > 0;
      return (
        <Guidance
          title={multiple ? 'Keep your sign-in methods.' : `${action}.`}
          message={
            multiple
              ? `We're updating sign-in. Reconnect ${provider} to keep using it with this account.`
              : `We're moving to a new sign-in system. Reconnect ${provider} to keep using it with this account.`
          }
        >
          {multiple && (
            <p>
              {screen.otherPending} other {screen.otherPending === 1 ? 'method' : 'methods'} to
              reconnect
            </p>
          )}
          {screen.hasAttempt
            ? submit('cancel', 'Try again')
            : submit('start', action, screen.selection)}
        </Guidance>
      );
    }
    case 'ready':
      return (
        <Guidance
          title="Finish moving your account."
          message="We're moving to a new sign-in system. Use your previous sign-in method once to move your account."
        >
          {submit('finish', 'Continue')}
        </Guidance>
      );
    case 'complete':
      return (
        <Guidance
          title="Your sign-in is ready."
          message={`You're still using the same account. You can sign in with ${screen.provider ? providerNames[screen.provider] : 'your previous method'}.`}
        >
          {screen.destination || !flowId ? (
            <Button asChild>
              <a href={screen.destination ?? '/profile'}>Continue</a>
            </Button>
          ) : (
            submit('resume', 'Continue')
          )}
        </Guidance>
      );
  }
}
