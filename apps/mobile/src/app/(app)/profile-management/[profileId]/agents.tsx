import { ProfileSectionRoute } from '@/components/profiles/profile-section-route';
import { ProfileAgentsScreen } from '@/components/profiles/profile-agents-screen';
import { getProfileAgentsPath } from '@/lib/profile-agent-navigation';

export default function AppStackProfileAgentsRoute() {
  return (
    <ProfileSectionRoute stack="app" selfPath={getProfileAgentsPath}>
      {({ profileId, organizationId, backFallback }) => (
        <ProfileAgentsScreen
          profileId={profileId}
          organizationId={organizationId}
          backFallback={backFallback}
        />
      )}
    </ProfileSectionRoute>
  );
}
