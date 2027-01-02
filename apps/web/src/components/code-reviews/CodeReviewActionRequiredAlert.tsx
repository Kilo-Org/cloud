import React from 'react';
import Link from 'next/link';
import { ExternalLink, TriangleAlert } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { CodeReviewActionRequiredState } from '@/lib/code-reviews/action-required-shared';
import {
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
} from '@/lib/code-reviews/action-required-shared';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

type CodeReviewActionRequiredAlertProps = {
  actionRequired: CodeReviewActionRequiredState;
  organizationId?: string;
  platform?: 'github' | 'gitlab' | 'bitbucket';
  compact?: boolean;
};

export function CodeReviewActionRequiredAlert({
  actionRequired,
  organizationId,
  platform,
  compact = false,
}: CodeReviewActionRequiredAlertProps) {
  const copy = getCodeReviewActionRequiredCopy(actionRequired.reason, actionRequired.projectPath);
  const recoveryHref = getCodeReviewActionRequiredRecoveryHref(
    actionRequired.reason,
    organizationId,
    platform,
    actionRequired.projectUrl
  );
  const externalRecoveryUrl = toSafeHttpUrl(recoveryHref);
  const isMailto = recoveryHref.startsWith('mailto:');

  const cta = (
    <Button
      variant="outline"
      size="sm"
      asChild
      className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
    >
      {externalRecoveryUrl ? (
        <a href={externalRecoveryUrl} target="_blank" rel="noopener noreferrer">
          {copy.recoveryLabel}
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      ) : isMailto ? (
        <a href={recoveryHref}>
          {copy.recoveryLabel}
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      ) : (
        <Link href={recoveryHref}>
          {copy.recoveryLabel}
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </Link>
      )}
    </Button>
  );

  return (
    <Alert variant="destructive" className={compact ? 'py-3' : undefined}>
      <TriangleAlert className="h-4 w-4" aria-hidden="true" />
      <AlertTitle className="line-clamp-none">{copy.title}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>{copy.description}</p>
        {cta}
      </AlertDescription>
    </Alert>
  );
}
