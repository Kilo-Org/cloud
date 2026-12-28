import { ProfileSectionRoute } from '@/components/profiles/profile-section-route';
import { ProfileMcpScreen } from '@/components/profiles/profile-mcp-screen';
import { getProfileMcpPath } from '@/lib/profile-agent-navigation';

export default function AppStackProfileMcpRoute() {
  return (
    <ProfileSectionRoute stack="app" selfPath={getProfileMcpPath}>
      {({ profileId, organizationId, backFallback }) => (
        <ProfileMcpScreen
          profileId={profileId}
          organizationId={organizationId}
          backFallback={backFallback}
        />
      )}
    </ProfileSectionRoute>
  );
}
