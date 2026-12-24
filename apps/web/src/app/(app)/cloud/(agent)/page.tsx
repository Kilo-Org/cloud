import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { NewSessionPanel } from '@/components/cloud-agent-next/NewSessionPanel';

type PageProps = {
  searchParams: Promise<{ settings?: string }>;
};

export default async function PersonalCloudPage({ searchParams }: PageProps) {
  const { settings } = await searchParams;
  const callbackPath =
    settings === undefined ? '/cloud' : `/cloud?settings=${encodeURIComponent(settings)}`;
  const { user } = await getServerComponentUserOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );
  return <NewSessionPanel userId={user.id} />;
}
