'use client';

import type { ComponentType } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { BitbucketLogo } from '@/components/auth/BitbucketLogo';
import { DiscordLogo } from '@/components/auth/DiscordLogo';
import { GitHubLogo } from '@/components/auth/GitHubLogo';
import { GitLabLogo } from '@/components/auth/GitLabLogo';
import { CheckCircle2, XCircle, Clock, ArrowRight, CircleDot, Database, Hash } from 'lucide-react';
import type { Platform, PlatformType } from '@/lib/integrations/platform-definitions';
import { cn } from '@/lib/utils';

export type GitHubIdentityStatus = 'connected' | 'revoked';

type PlatformCardProps = {
  platform: Platform;
  githubIdentityStatus?: GitHubIdentityStatus;
  onNavigate?: (platformId: string) => void;
};

type PlatformIconComponent = ComponentType<{ className?: string }>;

const PLATFORM_ICONS: Partial<Record<PlatformType, PlatformIconComponent>> = {
  github: ({ className }) => <GitHubLogo className={className} />,
  gitlab: ({ className }) => <GitLabLogo className={className} />,
  bitbucket: ({ className }) => <BitbucketLogo className={className} />,
  discord: ({ className }) => <DiscordLogo className={className} />,
  slack: ({ className }) => <Hash className={className} aria-hidden="true" />,
  linear: ({ className }) => <CircleDot className={className} aria-hidden="true" />,
  dolthub: ({ className }) => <Database className={className} aria-hidden="true" />,
};

const PlatformIcon = ({ platform }: { platform: Platform }) => {
  const Icon = PLATFORM_ICONS[platform.id];
  if (Icon) {
    return <Icon className="size-5" />;
  }

  return (
    <span className="text-sm font-semibold tracking-tight uppercase" aria-hidden="true">
      {platform.name.slice(0, 1)}
    </span>
  );
};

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
      data-platform-id={platform.id}
      className={cn(
        'flex flex-col justify-between transition-colors focus-within:border-border-strong',
        platform.enabled ? 'cursor-pointer hover:border-border-strong' : 'cursor-not-allowed'
      )}
      onClick={platform.enabled ? handleClick : undefined}
    >
      <CardHeader>
        <div className="flex items-start gap-3">
          <div
            className="bg-surface-inset text-muted-foreground flex size-10 shrink-0 items-center justify-center rounded-lg border border-border"
            aria-hidden="true"
            data-platform-icon={platform.id}
          >
            <PlatformIcon platform={platform} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <CardTitle>{platform.name}</CardTitle>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusBadge status={platform.status} />
              {githubIdentityStatus ? <GitHubIdentityBadge status={githubIdentityStatus} /> : null}
            </div>
            <CardDescription>{description}</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {platform.enabled ? (
          <Button
            type="button"
            variant="outline"
            className="group min-h-control-touch w-full sm:min-h-9"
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
