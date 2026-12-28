'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CheckCircle2, XCircle, Clock, ArrowRight, Database } from 'lucide-react';
import { BitbucketLogo } from '@/components/auth/BitbucketLogo';
import { DiscordLogo } from '@/components/auth/DiscordLogo';
import { GitHubLogo } from '@/components/auth/GitHubLogo';
import { GitLabLogo } from '@/components/auth/GitLabLogo';
import { LinearIcon } from '@/app/(app)/claw/components/icons/LinearIcon';
import { SlackIcon } from '@/app/(app)/claw/components/icons/SlackIcon';
import type { Platform } from '@/lib/integrations/platform-definitions';
import { cn } from '@/lib/utils';

export type GitHubIdentityStatus = 'connected' | 'revoked';

type PlatformCardProps = {
  platform: Platform;
  githubIdentityStatus?: GitHubIdentityStatus;
  onNavigate?: (platformId: string) => void;
};

function PlatformIcon({ platformId }: { platformId: Platform['id'] }) {
  const className = 'size-5';

  switch (platformId) {
    case 'github':
      return <GitHubLogo className={className} />;
    case 'gitlab':
      return <GitLabLogo className={className} />;
    case 'bitbucket':
      return <BitbucketLogo className={className} />;
    case 'slack':
      return <SlackIcon className={className} />;
    case 'discord':
      return <DiscordLogo className={className} />;
    case 'linear':
      return <LinearIcon className={className} />;
    default:
      return <Database className={className} aria-hidden="true" />;
  }
}

const StatusBadge = ({ status }: { status: Platform['status'] }) => {
  switch (status) {
    case 'installed':
      return (
        <Badge variant="new" className="flex items-center gap-1">
          <CheckCircle2 className="size-3" aria-hidden="true" />
          Installed
        </Badge>
      );
    case 'not_installed':
      return (
        <Badge variant="secondary" className="flex items-center gap-1">
          <XCircle className="size-3" aria-hidden="true" />
          Not Installed
        </Badge>
      );
    case 'coming_soon':
      return (
        <Badge variant="outline" className="flex items-center gap-1">
          <Clock className="size-3" aria-hidden="true" />
          Coming Soon
        </Badge>
      );
  }
};

const GitHubIdentityBadge = ({ status }: { status: GitHubIdentityStatus }) => {
  if (status === 'connected') {
    return (
      <Badge variant="new" className="flex items-center gap-1">
        <CheckCircle2 className="size-3" aria-hidden="true" />
        Identity connected
      </Badge>
    );
  }

  return (
    <Badge variant="warning" className="flex items-center gap-1">
      <XCircle className="size-3" aria-hidden="true" />
      Reconnect identity
    </Badge>
  );
};

export function PlatformCard({ platform, githubIdentityStatus, onNavigate }: PlatformCardProps) {
  const handleClick = () => {
    if (platform.enabled && onNavigate) {
      onNavigate(platform.id);
    }
  };

  const description =
    githubIdentityStatus === 'connected'
      ? platform.status === 'installed'
        ? 'Your GitHub identity is connected and personal repository access is set up.'
        : 'Your GitHub identity is connected. Set up personal repository access here, or use access from an organization.'
      : githubIdentityStatus === 'revoked'
        ? 'Reconnect your GitHub identity to let Cloud Agent act as you. Repository access is managed separately.'
        : platform.description;

  return (
    <Card
      data-slot="platform-card"
      data-platform={platform.id}
      className={cn(
        'flex flex-col justify-between transition-colors motion-reduce:transition-none focus-within:border-border-strong',
        platform.enabled ? 'cursor-pointer hover:border-border-strong' : 'cursor-not-allowed'
      )}
      onClick={platform.enabled ? handleClick : undefined}
    >
      <CardHeader>
        <div className="flex items-start gap-3">
          <div
            className="bg-surface-inset text-foreground flex size-10 shrink-0 items-center justify-center rounded-lg border border-border"
            aria-hidden="true"
          >
            <PlatformIcon platformId={platform.id} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>{platform.name}</CardTitle>
              <StatusBadge status={platform.status} />
              {githubIdentityStatus ? <GitHubIdentityBadge status={githubIdentityStatus} /> : null}
            </div>
            <CardDescription className="mt-2">{description}</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {platform.enabled ? (
          <Button
            type="button"
            variant="outline"
            className="group relative min-h-control-touch w-full sm:min-h-9 sm:after:absolute sm:after:inset-x-0 sm:after:-inset-y-1 sm:after:content-['']"
            onClick={event => {
              event.stopPropagation();
              handleClick();
            }}
          >
            {platform.status === 'installed' || githubIdentityStatus
              ? 'Manage Integration'
              : 'Configure'}
            <ArrowRight
              className="ml-2 size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-1"
              aria-hidden="true"
            />
          </Button>
        ) : (
          <div className="text-muted-foreground py-2 text-center text-sm">
            This integration will be available soon
          </div>
        )}
      </CardContent>
    </Card>
  );
}
