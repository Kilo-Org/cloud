import { ProfileOverviewRoute } from '@/components/profiles/profile-management-routes';
import { ProfileOverviewScreen } from '@/components/profiles/profile-overview-screen';

export default function ProfileOverviewRouteScreen() {
  return <ProfileOverviewRoute stack="profileTab" screen={ProfileOverviewScreen} />;
}
