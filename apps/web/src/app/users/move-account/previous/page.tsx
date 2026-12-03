import { notFound } from 'next/navigation';
import { SignInForm } from '@/components/auth/SignInForm';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { GuidedPasskeyProof } from '../passkey-proof';
import {
  guidedFlowIdSchema,
  guidedMigrationEnvironment,
  guidedPagePath,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';

export default async function GuidedPreviousPage({
  searchParams,
}: {
  searchParams: Promise<{ flow?: string; sso?: string }>;
}) {
  if (guidedMigrationEnvironment() === null) notFound();
  const { flow, sso } = await searchParams;
  const flowId = guidedFlowIdSchema.safeParse(flow).data;
  const company = sso === 'true';
  return (
    <AuthPageLayout>
      <SignInForm
        searchParams={{}}
        title={company ? 'Verify your company sign-in.' : 'Verify your previous sign-in.'}
        guidedPreviousSignIn
        passkeyAction={<GuidedPasskeyProof flow={flowId} previous />}
        subtitle="Use a method already connected to the account you want to move."
        guidedCallbackPath={guidedPagePath(MOVE_ACCOUNT_PATH, flowId)}
        ssoMode={company}
        emailOnly={company}
      />
    </AuthPageLayout>
  );
}
