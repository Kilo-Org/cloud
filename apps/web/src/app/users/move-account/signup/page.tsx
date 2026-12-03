import { notFound } from 'next/navigation';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { SignInForm } from '@/components/auth/SignInForm';
import {
  GUIDED_SIGNUP_PATH,
  guidedFlowIdSchema,
  guidedMigrationEnvironment,
  guidedPagePath,
} from '@/lib/auth/guided-migration-config';

/**
 * "Create an account" from the guided move: a verified email creates the account on Web, which is
 * then imported to UTS and resumes the issuer flow as that account. It never returns to the UTS
 * sign-in, whose unknown identity would only lead back to the move.
 */
export default async function GuidedSignupPage({
  searchParams,
}: {
  searchParams: Promise<{ flow?: string }>;
}) {
  if (guidedMigrationEnvironment() === null) notFound();
  const { flow } = await searchParams;
  const flowId = guidedFlowIdSchema.safeParse(flow).data;
  return (
    <AuthPageLayout>
      <SignInForm
        searchParams={{}}
        title="Create your account."
        subtitle="Verify your email address to create a new account."
        guidedCallbackPath={guidedPagePath(GUIDED_SIGNUP_PATH, flowId)}
        emailOnly
        isSignUp
      />
    </AuthPageLayout>
  );
}
