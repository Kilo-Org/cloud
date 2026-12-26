import { ProfileSectionRoute } from '@/components/profiles/profile-section-route';
import { ProfileInstructionsScreen } from '@/components/profiles/profile-instructions-screen';
import { getProfileInstructionsPath } from '@/lib/profile-agent-navigation';

export default function ProfileInstructionsRoute() {
  return (
    <ProfileSectionRoute stack="profileTab" selfPath={getProfileInstructionsPath}>
      {({ profileId, organizationId, backFallback }) => (
        <ProfileInstructionsScreen
          profileId={profileId}
          organizationId={organizationId}
          backFallback={backFallback}
        />
      )}
    </ProfileSectionRoute>
  );
}
