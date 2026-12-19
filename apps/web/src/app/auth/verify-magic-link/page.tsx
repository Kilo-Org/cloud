import { redirect } from 'next/navigation';

/** Legacy NextAuth magic-link verification URL; UTS handles email sign-in via one-time codes. */
export default function VerifyMagicLinkPage() {
  redirect('/users/sign_in');
}
