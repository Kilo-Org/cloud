import { ProfileOverviewRoute } from '@/components/profiles/profile-management-routes';
import { ProfileOverviewScreen } from '@/components/profiles/profile-overview-screen';

export default function AppStackProfileOverviewRoute() {
  return <ProfileOverviewRoute stack="app" screen={ProfileOverviewScreen} />;
}
