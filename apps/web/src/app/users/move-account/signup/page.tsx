import { notFound } from 'next/navigation';
import { AuthPageLayout } from '@/components/auth/AuthPageLayout';
import { SignInForm } from '@/components/auth/SignInForm';
import { GUIDED_SIGNUP_PATH, guidedMigrationEnvironment } from '@/lib/auth/guided-migration-config';

export default function GuidedSignupPage() {
  if (guidedMigrationEnvironment() === null) notFound();
  return (
    <AuthPageLayout>
      <SignInForm
        searchParams={{}}
        title="Create your account."
        subtitle="Verify your email address to create a new account."
        guidedCallbackPath={GUIDED_SIGNUP_PATH}
        emailOnly
        isSignUp
      />
    </AuthPageLayout>
  );
}
