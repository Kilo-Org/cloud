import { ProfileSectionRoute } from '@/components/profiles/profile-section-route';
import { ProfileKiloCommandsScreen } from '@/components/profiles/profile-kilo-commands-screen';
import { getProfileSlashCommandsPath } from '@/lib/profile-agent-navigation';

export default function AppStackProfileSlashCommandsRoute() {
  return (
    <ProfileSectionRoute stack="app" selfPath={getProfileSlashCommandsPath}>
      {({ profileId, organizationId, backFallback }) => (
        <ProfileKiloCommandsScreen
          profileId={profileId}
          organizationId={organizationId}
          backFallback={backFallback}
        />
      )}
    </ProfileSectionRoute>
  );
}
