import { ProfileSectionRoute } from '@/components/profiles/profile-section-route';
import { ProfileVariablesScreen } from '@/components/profiles/profile-variables-screen';
import { getProfileVariablesPath } from '@/lib/profile-agent-navigation';

export default function AppStackProfileVariablesRoute() {
  return (
    <ProfileSectionRoute stack="app" selfPath={getProfileVariablesPath}>
      {({ profileId, organizationId, backFallback }) => (
        <ProfileVariablesScreen
          profileId={profileId}
          organizationId={organizationId}
          backFallback={backFallback}
        />
      )}
    </ProfileSectionRoute>
  );
}
