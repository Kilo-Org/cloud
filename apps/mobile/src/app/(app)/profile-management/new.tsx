import { NewProfileRoute } from '@/components/profiles/profile-management-routes';
import { NewProfileScreen } from '@/components/profiles/new-profile-screen';

export default function AppStackNewProfileRoute() {
  return <NewProfileRoute stack="app" screen={NewProfileScreen} />;
}
