'use client';

import Link from 'next/link';
import { ArrowRight, BookOpenText, CheckCircle2, Shield } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card';

const SECURITY_AGENT_DOCS_URL = 'https://kilo.ai/docs/deploy-secure/security-reviews';

const setupSteps = [
  {
    title: 'Install the Kilo GitHub App',
    description: 'Connect GitHub to your personal account or organization.',
  },
  {
    title: 'Choose repositories',
    description: 'Grant access only to the repositories you want Security Agent to monitor.',
  },
  {
    title: 'Review and enable',
    description:
      'Confirm repository scope in settings, then enable Security Agent to sync Dependabot alerts.',
  },
];

type SecurityAgentGitHubInstallCtaProps = {
  installUrl?: string;
};

export function SecurityAgentGitHubInstallCta({ installUrl }: SecurityAgentGitHubInstallCtaProps) {
  return (
    <Card className="mx-auto w-full max-w-3xl overflow-hidden">
      <CardHeader className="gap-4 p-5 pb-4 sm:p-6 sm:pb-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0 space-y-2">
            <div className="flex items-center gap-3">
              <div className="bg-surface-overlay flex size-9 shrink-0 items-center justify-center rounded-lg">
                <Shield className="text-foreground size-4" aria-hidden="true" />
              </div>
              <p className="type-eyebrow text-muted-foreground">GitHub onboarding</p>
            </div>
            <h2 className="type-heading">Connect GitHub to get started</h2>
            <CardDescription className="type-body text-muted-foreground max-w-xl">
              Install the Kilo GitHub App to sync Dependabot alerts and manage security findings
              across your repositories.
            </CardDescription>
          </div>

          <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
            {installUrl ? (
              <Button asChild className="min-h-control-touch w-full sm:min-h-9 sm:w-auto">
                <Link href={installUrl}>
                  Install GitHub App
                  <ArrowRight aria-hidden="true" />
                </Link>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              asChild
              className="min-h-control-touch w-full sm:min-h-9 sm:w-auto"
            >
              <Link href={SECURITY_AGENT_DOCS_URL} target="_blank" rel="noreferrer">
                <BookOpenText aria-hidden="true" />
                Read the setup guide
              </Link>
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4 p-5 pt-0 sm:p-6 sm:pt-0">
        <ol className="border-border divide-border divide-y border-t">
          {setupSteps.map((step, index) => (
            <li
              key={step.title}
              className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3 gap-y-1 py-3 sm:grid-cols-[1.25rem_12rem_minmax(0,1fr)] sm:items-baseline sm:gap-x-4"
            >
              <span className="text-muted-foreground font-mono text-xs tabular-nums">
                {index + 1}
              </span>
              <p className="type-label text-foreground">{step.title}</p>
              <p className="type-body text-muted-foreground col-start-2 sm:col-start-3">
                {step.description}
              </p>
            </li>
          ))}
        </ol>

        <section
          aria-labelledby="security-agent-github-permissions-title"
          className="border-border space-y-2 border-t pt-4"
        >
          <h3 id="security-agent-github-permissions-title" className="type-label text-foreground">
            Repository access and permissions
          </h3>
          <p className="type-body text-muted-foreground">
            Installing the Kilo GitHub App grants read access to repository metadata, checks,
            statuses, actions, and packages, plus the{' '}
            <code className="bg-surface-overlay text-foreground rounded-sm px-1.5 py-0.5 font-mono text-xs">
              vulnerability_alerts
            </code>{' '}
            permission and write access to repository contents, pull requests, issues, and workflows
            on the repositories you select.
          </p>
          <ul className="text-muted-foreground type-body grid gap-1.5 sm:grid-cols-3 sm:gap-4">
            <li className="flex items-start gap-2">
              <CheckCircle2
                className="text-status-success-icon mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>Read Dependabot alerts and their repository metadata.</span>
            </li>
            <li className="flex items-start gap-2">
              <CheckCircle2
                className="text-status-success-icon mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>Limit access to selected repositories when you install the app.</span>
            </li>
            <li className="flex items-start gap-2">
              <CheckCircle2
                className="text-status-success-icon mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>
                GitHub grants these permissions at install. Security Agent settings only control
                whether Kilo automates analysis or remediation.
              </span>
            </li>
          </ul>
        </section>
      </CardContent>
    </Card>
  );
}
