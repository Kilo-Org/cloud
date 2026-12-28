import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  approvalBrowserAuth,
  approvalCsrf,
  approvalEligibility,
  browserGrantHandle,
  kfactoryApprovalSetup,
  isApprovalBrowser,
} from '@/lib/kfactory-workflows/approval-authority';
import {
  approvalKey,
  approvalPath,
  canonicalUuid,
  readApproval,
} from '@/lib/kfactory-workflows/approval-state';
import { PasskeyApprovalSignOutButton } from '../passkey-approval/PasskeyApprovalSignOutButton';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Approve a KFactory workflow',
  robots: { index: false, follow: false },
  // Keep the form POST's Origin without sending a cross-origin Referer.
  referrer: 'same-origin',
};

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-4 sm:p-6">
      <div className="w-full max-w-lg space-y-4 rounded-lg border border-border bg-card p-5 text-foreground shadow-sm sm:p-6">
        <p className="text-xs font-medium text-muted-foreground">KFactory / Local development</p>
        <h1 className="text-xl font-semibold">{title}</h1>
        {children}
      </div>
    </main>
  );
}

export default async function KFactoryWorkflowApprovalPage({
  searchParams,
}: {
  searchParams: Promise<{ request?: string | string[] }>;
}) {
  const setup = kfactoryApprovalSetup();
  const activation = canonicalUuid.safeParse((await searchParams).request);
  if (!setup || !activation.success) notFound();
  const requestHeaders = await headers();
  const origin = new URL(setup.browser.appOrigin);
  if (!isAppOriginRequest(setup.browser, new Request(origin, { headers: requestHeaders }), origin))
    notFound();
  const path = approvalPath(activation.data);
  const signIn = (sso = false) =>
    `/users/sign_in?${new URLSearchParams({ callbackPath: path, ...(sso ? { sso: 'true' } : {}) })}`;

  const key = approvalKey(setup.browser.appOrigin, setup.deployment, activation.data);
  try {
    const [auth, record] = await Promise.all([
      approvalBrowserAuth(requestHeaders),
      readApproval(key),
    ]);
    if (auth.sessionCheckUnavailable) throw new Error('Session unavailable');
    if (!record || record.binding.organizationId !== setup.organizationId) {
      return (
        <Frame title="Approval link unavailable">Return to KFactory to start a new approval.</Frame>
      );
    }
    if (!auth.user) {
      return (
        <Frame title="Sign in to review this request">
          <p className="text-sm text-muted-foreground">Signing in does not approve the workflow.</p>
          <Button asChild>
            <Link href={signIn()}>Sign in to Kilo</Link>
          </Button>
        </Frame>
      );
    }
    if (!isApprovalBrowser(auth, record)) {
      return (
        <Frame title="Use the account that requested approval">
          <p className="text-sm text-muted-foreground">
            Sign in to Kilo with the account you used in KFactory.
          </p>
          <PasskeyApprovalSignOutButton
            callbackUrl={signIn()}
            expectedUserId={auth.user.id}
            label="Switch accounts"
          />
        </Frame>
      );
    }

    const formFields = (csrf: string) => (
      <>
        <input type="hidden" name="request" value={activation.data} />
        <input type="hidden" name="csrf" value={csrf} />
      </>
    );
    if (record.phase === 'revoked' || record.phase === 'denied' || record.phase === 'refused') {
      const title = {
        revoked: 'Approval withdrawn',
        denied: 'Approval denied',
        refused: 'Approval refused',
      }[record.phase];
      return (
        <Frame title={title}>
          This activation cannot be approved. Return to KFactory to start again.
        </Frame>
      );
    }
    if (record.phase !== 'pending') {
      const title =
        record.phase === 'approved'
          ? 'Approval recorded'
          : record.phase === 'revoking'
            ? 'Withdrawal pending'
            : 'Approval submitted';
      return (
        <Frame title={title}>
          <p className="text-sm text-muted-foreground">
            {record.phase === 'revoking'
              ? 'KFactory cannot retrieve this approval. Retry withdrawal to confirm the grant is revoked.'
              : 'Return to KFactory to check the activation status. You can withdraw this approval here.'}
          </p>
          <form method="post" action="/api/auth/kfactory/workflow-approval">
            {formFields(approvalCsrf(setup, record, auth))}
            <Button type="submit" name="action" value="revoke" variant="destructive">
              {record.phase === 'revoking' ? 'Retry withdrawal' : 'Withdraw approval'}
            </Button>
          </form>
        </Frame>
      );
    }
    if (Date.now() >= record.expiresAt) {
      return (
        <Frame title="Approval link expired">Return to KFactory to start a new approval.</Frame>
      );
    }
    const eligibility = await approvalEligibility(auth, key, record);
    if (eligibility.status === 'sso_required') {
      return (
        <Frame title="Sign in with organization SSO">
          <p className="text-sm text-muted-foreground">
            This organization requires SSO before you can approve a workflow.
          </p>
          <PasskeyApprovalSignOutButton
            callbackUrl={signIn(true)}
            expectedUserId={auth.user.id}
            label="Sign in with SSO"
          />
        </Frame>
      );
    }
    if (eligibility.status === 'ineligible') {
      return (
        <Frame title="Workflow cannot be approved">
          Your organization or repository access has changed. Return to KFactory to start again.
        </Frame>
      );
    }
    const canApprove =
      (await browserGrantHandle(setup, auth, requestHeaders.get('cookie'))) !== null;
    const { factory, organizationId, workflowRevision } = record.binding;
    const details = [
      ['Workspace', factory.workspaceId],
      ['Workflow', factory.workflowId],
      ['Workflow revision', workflowRevision],
      ['Activation', factory.activationVersion],
      ['GitHub repository', factory.repository],
      ['Payer', `${eligibility.payer} (${organizationId})`],
    ];
    return (
      <Frame
        title={
          canApprove ? 'Approve this KFactory workflow?' : 'Sign in again to approve this workflow'
        }
      >
        <p className="text-sm text-muted-foreground">
          This allows KFactory to run this activation using the organization&apos;s Cloud Agent
          budget, even after you sign out.
        </p>
        <dl className="grid grid-cols-1 gap-2 rounded-md bg-muted/50 p-3 text-sm sm:grid-cols-[auto_1fr] sm:gap-x-4">
          {details.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-mono break-all">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm text-muted-foreground">
          Requested access: use Cloud Agent sandboxes with the organization&apos;s connected GitHub
          App for this repository only. Its existing permissions may allow the agent to push changes
          or open pull requests.
        </p>
        {!canApprove && (
          <>
            <p className="text-sm text-muted-foreground">
              Kilo could not verify this browser session for workflow approval. No approval was
              recorded.
            </p>
            <PasskeyApprovalSignOutButton
              callbackUrl={signIn()}
              expectedUserId={auth.user.id}
              label="Sign in again"
            />
          </>
        )}
        <form
          method="post"
          action="/api/auth/kfactory/workflow-approval"
          className="flex flex-wrap gap-2"
        >
          {formFields(approvalCsrf(setup, eligibility.approval, auth))}
          {canApprove && (
            <Button type="submit" name="action" value="approve">
              Approve workflow and spending
            </Button>
          )}
          <Button type="submit" name="action" value="deny" variant="outline">
            Deny
          </Button>
        </form>
      </Frame>
    );
  } catch {
    return (
      <Frame title="Approval status unavailable">
        <p className="text-sm text-muted-foreground">
          Refresh this page to check before taking any further action in KFactory.
        </p>
      </Frame>
    );
  }
}
