'use client';

import { useState } from 'react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { getInitialsFromName } from '@/lib/utils';
import { Mail, Linkedin, Github, Edit } from 'lucide-react';
import { EditProfileDialog, type ProfileUpdatedFields } from './EditProfileDialog';
import type { ContributorChampionTier } from '@kilocode/db/schema-types';

type UserProfileCardProps = {
  name: string;
  email: string;
  imageUrl: string | null;
  hasCustomAvatar?: boolean;
  linkedinUrl: string | null;
  githubUrl: string | null;
  githubOAuthDisplayName: string | null;
  contributorChampionTier: ContributorChampionTier | null;
};

function formatContributorChampionTier(tier: ContributorChampionTier): string {
  if (tier === 'champion') return 'Champion';
  if (tier === 'ambassador') return 'Ambassador';
  return 'Contributor';
}

export function UserProfileCard({
  name,
  email,
  imageUrl,
  hasCustomAvatar = false,
  linkedinUrl,
  githubUrl,
  githubOAuthDisplayName,
  contributorChampionTier,
}: UserProfileCardProps) {
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [currentName, setCurrentName] = useState(name);
  const [currentImageUrl, setCurrentImageUrl] = useState(imageUrl);
  const [currentHasCustomAvatar, setCurrentHasCustomAvatar] = useState(hasCustomAvatar);
  const [currentLinkedinUrl, setCurrentLinkedinUrl] = useState(linkedinUrl);
  const [currentGithubUrl, setCurrentGithubUrl] = useState(githubUrl);

  function handleProfileUpdated(fields: ProfileUpdatedFields) {
    if (fields.display_name !== undefined) setCurrentName(fields.display_name);
    if ('image_url' in fields) {
      setCurrentImageUrl(fields.image_url ?? null);
      setCurrentHasCustomAvatar(Boolean(fields.image_url));
    }
    if (fields.linkedin_url !== undefined) setCurrentLinkedinUrl(fields.linkedin_url);
    if (fields.github_url !== undefined) setCurrentGithubUrl(fields.github_url);
  }

  const effectiveGithubUrl = githubOAuthDisplayName
    ? `https://github.com/${githubOAuthDisplayName}`
    : currentGithubUrl;

  return (
    <>
      <section aria-label="User profile" className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center space-x-4">
          <Avatar className="h-14 w-14 shrink-0">
            {currentImageUrl ? <AvatarImage src={currentImageUrl} alt={currentName} /> : null}
            <AvatarFallback className="text-xl">
              {getInitialsFromName(currentName || email)}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <h2 className="text-foreground truncate text-xl font-semibold">{currentName}</h2>
            <p className="text-muted-foreground flex items-center text-sm">
              <Mail className="mr-1.5 h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{email}</span>
            </p>
            {contributorChampionTier ? (
              <div className="mt-2">
                <Badge variant="secondary-outline">
                  Contributor Champions: {formatContributorChampionTier(contributorChampionTier)}
                </Badge>
              </div>
            ) : null}
            <div className="mt-2 flex flex-col gap-1">
              <ProfileLink
                icon={<Linkedin className="mr-1.5 h-3.5 w-3.5" />}
                url={currentLinkedinUrl}
                label="LinkedIn"
              />
              <ProfileLink
                icon={<Github className="mr-1.5 h-3.5 w-3.5" />}
                url={effectiveGithubUrl}
                label="GitHub"
              />
            </div>
          </div>
        </div>
        <button
          onClick={() => setEditDialogOpen(true)}
          className="hover:bg-muted inline-flex shrink-0 cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
          title="Edit profile"
          aria-label="Edit profile"
        >
          <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
        </button>
      </section>

      <EditProfileDialog
        open={editDialogOpen}
        onOpenChange={setEditDialogOpen}
        displayName={currentName}
        email={email}
        imageUrl={currentImageUrl}
        hasCustomAvatar={currentHasCustomAvatar}
        linkedinUrl={currentLinkedinUrl}
        githubUrl={currentGithubUrl}
        githubLinkedViaOAuth={Boolean(githubOAuthDisplayName)}
        onProfileUpdated={handleProfileUpdated}
      />
    </>
  );
}

function ProfileLink({
  icon,
  url,
  label,
}: {
  icon: React.ReactNode;
  url: string | null;
  label: string;
}) {
  const isSafeUrl = url && /^https?:\/\//i.test(url);

  if (!isSafeUrl) {
    return (
      <p className="text-muted-foreground/60 flex items-center text-sm">
        {icon}
        <span>{url ?? `${label} — Not set`}</span>
      </p>
    );
  }

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="text-muted-foreground hover:text-foreground flex items-center text-sm transition-colors"
    >
      {icon}
      <span className="truncate">{url}</span>
    </a>
  );
}
