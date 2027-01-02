'use client';

import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { OpenInExtensionButton } from '@/components/auth/OpenInExtensionButton';
import { EDITOR_OPTIONS } from '@/lib/editorOptions';
import { ExternalLink, Info, X } from 'lucide-react';
import { LANDING_URL } from '@kilocode/web-shared/lib/constants';

type OrganizationWelcomeHeaderProps = {
  organizationName: string;
  onDismiss: () => void;
};

export function OrganizationWelcomeHeader({
  organizationName,
  onDismiss,
}: OrganizationWelcomeHeaderProps) {
  return (
    <Card className="border-border bg-card">
      <CardContent className="p-6">
        <div className="flex items-start gap-4">
          <div className="shrink-0">
            <div className="bg-muted text-foreground flex h-10 w-10 items-center justify-center rounded-full">
              <Info className="h-5 w-5" aria-hidden="true" />
            </div>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-foreground mb-2 text-xl font-semibold">
                Welcome to {organizationName}!
              </h3>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={onDismiss}
                title="Dismiss"
                className="text-muted-foreground hover:text-foreground -mt-1 -mr-2 h-9 w-9 shrink-0"
                aria-label="Dismiss welcome message"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <p className="text-muted-foreground mb-4">
              You&apos;ve been added to the{' '}
              <strong className="text-foreground">{organizationName}</strong> organization. Click
              &apos;Open in VS Code&apos; to get started with Kilo Code.
            </p>
            <div className="flex flex-col gap-3 sm:flex-row">
              <OpenInExtensionButton
                className="h-10 w-full px-4 py-2 sm:w-auto"
                ideName="VS Code"
                logoSrc={EDITOR_OPTIONS.find(x => x.name === 'VS Code')?.logoSrc}
              />
              <Button asChild variant="outline" className="h-10 w-full px-4 py-2 sm:w-auto">
                <a href={`${LANDING_URL}/docs`} target="_blank" rel="noopener noreferrer">
                  Read documentation
                  <ExternalLink className="h-4 w-4" />
                </a>
              </Button>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
