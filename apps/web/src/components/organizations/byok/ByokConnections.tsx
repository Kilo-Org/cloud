'use client';

import React, { type ReactNode } from 'react';
import { OpenAILogo } from '@/components/auth/OpenAILogo';
import { ClaudeLogo } from '@/components/auth/ClaudeLogo';
import { Card } from '@/components/ui/card';
import { ConnectionModelsDialog } from './ByokModels';

export const connectionActionClass =
  'pointer-coarse:min-h-11 h-auto min-h-8 whitespace-normal text-left @2xl:only:min-w-52';

export const byokCardHeaderClass = 'grid grid-cols-[1fr_auto] items-center gap-4 p-4 pb-3 sm:px-5';
export const byokCardContentClass = 'p-4 pt-0 sm:px-5';

export function ByokConnections({
  children,
  organization = false,
}: {
  children: ReactNode;
  organization?: boolean;
}) {
  return (
    <section className="space-y-3">
      <header className="space-y-1">
        <h2 className="type-heading">Direct connections</h2>
        {organization && (
          <p className="type-body text-muted-foreground">
            Only owners and admins can manage organization-wide connections.
          </p>
        )}
      </header>
      <Card className="divide-y">{children}</Card>
    </section>
  );
}

export function ByokConnectionRow({
  connection,
  title,
  badge,
  actions,
  links,
  children,
}: {
  connection: 'chatgpt' | 'claude';
  title: string;
  badge?: ReactNode;
  actions?: ReactNode;
  links?: ReactNode;
  children: ReactNode;
}) {
  const Logo = connection === 'chatgpt' ? OpenAILogo : ClaudeLogo;
  return (
    <article className="@container p-4 sm:px-5">
      <div className="flex flex-col gap-3 @2xl:flex-row @2xl:items-center @2xl:justify-between @2xl:gap-6 @2xl:has-[details[open]]:items-start">
        <div className="min-w-0 flex-1 space-y-1 wrap-anywhere @sm:relative @sm:pl-8">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Logo className="size-5 shrink-0 @sm:absolute @sm:left-0 @sm:top-0.5" />
            <h3 className="text-sm font-semibold">{title}</h3>
            {badge}
          </div>
          {children}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1">
            <ConnectionModelsDialog connection={connection} />
            {links}
          </div>
        </div>
        {actions && (
          <div className="flex min-w-0 flex-wrap items-center gap-2 @sm:pl-8 @2xl:max-w-[44%] @2xl:justify-end @2xl:pl-0">
            {actions}
          </div>
        )}
      </div>
    </article>
  );
}
