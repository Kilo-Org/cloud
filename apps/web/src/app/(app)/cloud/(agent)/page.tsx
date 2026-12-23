import { getServerRenderUserOrRedirect } from '@/lib/auth/server-render-auth';
import { NewSessionPanel } from '@/components/cloud-agent-next/NewSessionPanel';

type PageProps = {
  searchParams: Promise<{ settings?: string }>;
};

export default async function PersonalCloudPage({ searchParams }: PageProps) {
  const { settings } = await searchParams;
  const callbackPath =
    settings === undefined ? '/cloud' : `/cloud?settings=${encodeURIComponent(settings)}`;
  const user = await getServerRenderUserOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );
  return <NewSessionPanel userId={user.id} />;
}
