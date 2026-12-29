import { createHmac } from 'node:crypto';
import type { Metadata } from 'next';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { requireAppShellUser } from '@/lib/app-shell/session';
import { ShellOutcome } from '../components/shell-outcome';
import { SupportChatWidget } from '../components/support-chat-widget';

export const metadata: Metadata = {
  title: 'Support',
  robots: { index: false, follow: false },
};

function startAgainOutcome() {
  return (
    <ShellOutcome
      kind="failure"
      title="Start again from the Kilo App"
      description={`This page's session has ended. Close this window and start again from the Kilo App, or email us at ${SUPPORT_EMAIL}.`}
    />
  );
}

function unavailableOutcome() {
  return (
    <ShellOutcome
      kind="failure"
      title="Live support chat unavailable"
      description={`Live support chat is temporarily unavailable. Email us at ${SUPPORT_EMAIL}, or close this window and try again from the Kilo App.`}
    />
  );
}

/**
 * Live support chat inside the shell. Pylon's identity secret and app id live
 * only on the server, so the page authenticates the shell session itself,
 * mints the identity hash server-side, and renders the hosted widget. The page
 * exposes no navigation or purchase surface.
 */
export default async function AppShellSupportChatPage() {
  const user = await requireAppShellUser();
  if (!user) {
    return startAgainOutcome();
  }
  if (user.is_bot) {
    return unavailableOutcome();
  }

  const appId = process.env.NEXT_PUBLIC_PYLON_APP_ID;
  if (!appId) {
    return unavailableOutcome();
  }

  let identitySecret: string;
  try {
    identitySecret = await readServerSecret('PYLON_IDENTITY_SECRET');
  } catch (error) {
    console.error('[app-shell-support-chat] failed to read the Pylon identity secret', {
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return unavailableOutcome();
  }
  if (!identitySecret) {
    return unavailableOutcome();
  }

  // Pylon's identity secret is hex-encoded and must be decoded to raw bytes before HMAC.
  const secretBytes = Buffer.from(identitySecret, 'hex');
  if (secretBytes.length === 0) {
    return unavailableOutcome();
  }

  const email = user.google_user_email;
  const name = user.google_user_name;
  const emailHash = createHmac('sha256', secretBytes).update(email).digest('hex');

  return (
    <>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Support</h1>
        <p className="text-muted-foreground text-sm">
          Chat with the Kilo support team without leaving the app.
        </p>
      </header>
      <SupportChatWidget appId={appId} email={email} name={name} emailHash={emailHash} />
    </>
  );
}
