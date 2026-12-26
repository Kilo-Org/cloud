import { ProfileSectionRoute } from '@/components/profiles/profile-section-route';
import { ProfileCommandsScreen } from '@/components/profiles/profile-commands-screen';
import { getProfileCommandsPath } from '@/lib/profile-agent-navigation';

export default function AppStackProfileCommandsRoute() {
  return (
    <ProfileSectionRoute stack="app" selfPath={getProfileCommandsPath} keyByScope>
      {({ profileId, organizationId, backFallback }) => (
        <ProfileCommandsScreen
          profileId={profileId}
          organizationId={organizationId}
          backFallback={backFallback}
        />
      )}
    </ProfileSectionRoute>
  );
}
