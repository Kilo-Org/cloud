import { RepoBindingsRoute } from '@/components/profiles/profile-management-routes';
import { RepoBindingsScreen } from '@/components/profiles/repo-bindings-screen';

export default function ProfileTabRepoBindingsRoute() {
  return <RepoBindingsRoute stack="profileTab" screen={RepoBindingsScreen} />;
}
