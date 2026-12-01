import { notFound, redirect } from 'next/navigation';
import { guidedMigrationEnvironment } from '@/lib/auth/guided-migration-config';

export default function GuidedSignupPage() {
  if (guidedMigrationEnvironment() === null) notFound();
  redirect('/users/sign_in?signup=true');
}
