import { ProfileSectionRoute } from '@/components/profiles/profile-section-route';
import { ProfileSkillsScreen } from '@/components/profiles/profile-skills-screen';
import { getProfileSkillsPath } from '@/lib/profile-agent-navigation';

export default function AppStackProfileSkillsRoute() {
  return (
    <ProfileSectionRoute stack="app" selfPath={getProfileSkillsPath}>
      {({ profileId, organizationId, backFallback }) => (
        <ProfileSkillsScreen
          profileId={profileId}
          organizationId={organizationId}
          backFallback={backFallback}
        />
      )}
    </ProfileSectionRoute>
  );
}
