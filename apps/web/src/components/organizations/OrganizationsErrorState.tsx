'use client';

import { AlertCircle, ExternalLink, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { OrganizationsPageHeader } from '@/components/organizations/OrganizationsPageHeader';
import { PageLayout } from '@/components/PageLayout';

export function OrganizationsErrorState({ retryable }: { retryable: boolean }) {
  return (
    <PageLayout title="Personal workspace">
      <div className="flex w-full min-w-0 flex-col gap-6">
        <OrganizationsPageHeader />
        <div
          role="alert"
          className="border-status-destructive-border bg-status-destructive-surface text-status-destructive flex flex-col gap-4 rounded-xl border p-4 sm:p-6"
        >
          <div className="flex items-start gap-3">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="flex min-w-0 flex-col gap-1">
              <h2 className="type-heading text-status-destructive">
                {retryable ? 'Unable to load organizations' : 'Organizations unavailable'}
              </h2>
              <p className="type-body text-status-destructive">
                {retryable
                  ? 'We could not load your organizations. Check your connection and try again.'
                  : 'We could not load your organizations. Contact support and we will help you get this sorted.'}
              </p>
            </div>
          </div>
          {retryable ? (
            <div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full sm:min-h-9 sm:w-auto sm:pointer-coarse:min-h-11"
                onClick={() => window.location.reload()}
              >
                <RefreshCw aria-hidden="true" />
                Try again
              </Button>
            </div>
          ) : (
            <div>
              <Button
                asChild
                variant="outline"
                className="min-h-11 w-full sm:min-h-9 sm:w-auto sm:pointer-coarse:min-h-11"
              >
                <a href="https://kilo.ai/support" target="_blank" rel="noopener noreferrer">
                  <ExternalLink aria-hidden="true" />
                  Contact support
                </a>
              </Button>
            </div>
          )}
        </div>
      </div>
    </PageLayout>
  );
}
