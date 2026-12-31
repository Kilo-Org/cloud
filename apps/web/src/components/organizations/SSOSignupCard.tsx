import { CardLoadFailure } from '@/components/CardLoadFailure';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Shield, ArrowRight, Loader2, CheckCircle } from 'lucide-react';
import { use } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { toast } from 'sonner';
import { usePostHog } from 'posthog-js/react';
import type {
  OrganizationRole,
  OrganizationSsoConfigView,
  OrganizationSsoPolicyView,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { canManageOrganization } from '@kilocode/app-shared/organizations';

export type SSOSignupOrganization = {
  id: string;
  sso_domains: string[];
  effectiveSsoPolicy: OrganizationSsoPolicyView;
};

export type InitialSsoConfig = Extract<OrganizationSsoConfigView, { kind: 'status' }> | false;

type SSOSignupCardProps = {
  organization: SSOSignupOrganization;
  role: OrganizationRole;
  /**
   * True inside the app shell, whose pages may not send the user to the
   * marketing site: the setup button becomes a plain statement instead.
   */
  shell?: boolean;
  /**
   * Server-loaded SSO status. Seeds the config query (including `false` for an
   * organization with no WorkOS configuration) while keeping it refetchable.
   */
  initialSsoConfig?: InitialSsoConfig;
};

// SSO Hooks following the same pattern as hooks.ts
function useOrganizationSSOConfig(
  organizationId: string,
  enabled: boolean,
  initialData?: InitialSsoConfig
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.sso.getConfig.queryOptions<InitialSsoConfig>(
      { organizationId },
      { enabled, initialData }
    )
  );
}

function useGenerateAdminPortalLink() {
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.sso.generateAdminPortalLink.mutationOptions({
      onSuccess: data => {
        window.open(data.link, '_blank', 'noopener,noreferrer');
      },
      onError: error => {
        toast.error(error.message || 'Failed to generate admin portal link');
      },
    })
  );
}

export function DeferredSSOSignupCard({
  initialSsoConfigPromise,
  ...props
}: Omit<SSOSignupCardProps, 'initialSsoConfig'> & {
  initialSsoConfigPromise: Promise<InitialSsoConfig | undefined>;
}) {
  const initialSsoConfig = use(initialSsoConfigPromise);
  return <SSOSignupCard {...props} initialSsoConfig={initialSsoConfig} />;
}

export function SSOSignupCard({
  organization,
  role,
  shell = false,
  initialSsoConfig,
}: SSOSignupCardProps) {
  const organizationId = organization.id;
  const inheritedPolicy = organization.effectiveSsoPolicy.source === 'direct_parent';
  const {
    data: fetchedSsoConfig,
    isLoading,
    error,
    refetch,
  } = useOrganizationSSOConfig(organizationId, !inheritedPolicy, initialSsoConfig);
  const ssoConfig = fetchedSsoConfig !== undefined ? fetchedSsoConfig : initialSsoConfig;
  const statusError = ssoConfig === undefined ? error : undefined;
  const statusLoading = ssoConfig === undefined && isLoading;
  const generatePortalLink = useGenerateAdminPortalLink();
  const posthog = usePostHog();

  const handleSetupSSO = () => {
    posthog?.capture('sso_setup_initiated', { organizationId });
    window.open('https://kilo.ai/setup-sso', '_blank', 'noopener,noreferrer');
  };

  const handleDomainVerification = () => {
    generatePortalLink.mutate({ organizationId, linkType: 'domain-verification' });
  };

  const handleSSOConfiguration = () => {
    generatePortalLink.mutate({ organizationId, linkType: 'sso' });
    posthog?.capture('sso_setup_initiated', { organizationId });
  };

  const handleDirectorySync = () => {
    generatePortalLink.mutate({ organizationId, linkType: 'dsync' });
  };

  if (inheritedPolicy) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <Shield className="mr-2 inline size-4" />
            Single Sign-On (SSO)
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="border-status-success-border bg-status-success-surface flex items-center gap-2 rounded-md border p-3">
            <CheckCircle className="text-status-success-icon size-4" />
            <span className="type-label text-status-success">Managed by parent organization</span>
          </div>
          <p className="type-body text-muted-foreground">
            Members using{' '}
            <code className="bg-surface-inset rounded-sm px-1.5 py-0.5 font-mono">
              @{organization.effectiveSsoPolicy.domains.join(', @')}
            </code>{' '}
            must authenticate through the parent organization's SSO provider. SSO settings are
            managed by the parent organization.
          </p>
        </CardContent>
      </Card>
    );
  }

  // The dashboard hides this card when its status read fails, because the rest
  // of that page still stands. A shell page is this card, so the same failure is
  // the whole page: answer it, with the retry the reader would otherwise have to
  // find by reloading the in-app browser.
  if (statusError) {
    if (!shell) return null;
    return (
      <CardLoadFailure
        title="Could not load SSO settings"
        description="The request did not complete. Try again, or close this window and reopen it from the Kilo App."
        onRetry={() => void refetch()}
      />
    );
  }
  if (statusLoading) {
    // The shell page holds this card alone, so reserve its space instead of
    // flashing an empty page while the status read settles.
    return shell ? <Skeleton className="h-40 w-full" /> : null;
  }

  // Show existing config if it exists (ssoConfig will be false if no config exists)
  if (ssoConfig && typeof ssoConfig === 'object') {
    const isDomainVerified = ssoConfig.isDomainVerified;
    const hasConnection = ssoConfig.hasConnection;
    const domain = ssoConfig.domain || organization.sso_domains[0] || 'your domain';

    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <Shield className="mr-2 inline h-5 w-5" />
            Single Sign-On (SSO) Configuration
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-4">
            {/* Show different copy based on SSO configuration status */}
            {isDomainVerified && hasConnection ? (
              <p className="text-muted-foreground text-sm">
                SSO is configured for this organization. New users can still be invited via the Kilo
                Code dashboard, but emails matching your verified domain must login through SSO.
                Contact support if you need to disable SSO.
              </p>
            ) : (
              <>
                <p className="text-muted-foreground text-sm">
                  Configure your organization's Single Sign-On settings.
                </p>

                {/* Status Indicators - only show when SSO is not fully configured */}
                <div className="space-y-2">
                  {/* Domain Verification Status */}
                  <div className="bg-muted/50 flex items-center justify-between gap-2 rounded-md p-3">
                    <div className="flex items-center gap-2">
                      {isDomainVerified ? (
                        <>
                          <CheckCircle className="h-5 w-5 text-green-600" />
                          <span className="text-muted-foreground text-sm">
                            <code className="bg-muted text-muted-foreground rounded px-1 text-xs">
                              {domain}
                            </code>{' '}
                            Domain Verified
                          </span>
                        </>
                      ) : (
                        <>
                          <div className="border-muted-foreground/30 h-5 w-5 rounded-full border-2" />
                          <span className="text-muted-foreground text-sm">
                            <code className="bg-muted text-muted-foreground rounded px-1 text-xs">
                              {domain}
                            </code>{' '}
                            Domain Verification Pending
                          </span>
                        </>
                      )}
                    </div>
                    {/* Verify Domain Link - owners only, on a page outside the shell */}
                    {!shell && !isDomainVerified && canManageOrganization(role) && (
                      <button
                        onClick={handleDomainVerification}
                        disabled={generatePortalLink.isPending}
                        className="cursor-pointer text-sm text-primary underline hover:text-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {generatePortalLink.isPending ? 'Opening...' : 'Verify'}
                      </button>
                    )}
                  </div>

                  {/* SSO Configuration Status/Button */}
                  {hasConnection ? (
                    shell ? (
                      <div className="bg-muted/50 flex w-full items-center gap-2 rounded-md p-3 text-left">
                        <CheckCircle className="h-5 w-5 text-green-600" />
                        <span className="text-muted-foreground text-sm">SSO Configured</span>
                      </div>
                    ) : (
                      <button
                        onClick={handleSSOConfiguration}
                        disabled={generatePortalLink.isPending}
                        className="bg-muted/50 hover:bg-muted/70 flex w-full cursor-pointer items-center gap-2 rounded-md p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {generatePortalLink.isPending ? (
                          <Loader2 className="h-5 w-5 animate-spin text-green-600" />
                        ) : (
                          <CheckCircle className="h-5 w-5 text-green-600" />
                        )}
                        <span className="text-muted-foreground text-sm">
                          {generatePortalLink.isPending ? 'Opening...' : 'SSO Configured'}
                        </span>
                      </button>
                    )
                  ) : (
                    <div className="bg-muted/50 flex items-center justify-between gap-2 rounded-md p-3">
                      <div className="flex items-center gap-2">
                        <div className="border-muted-foreground/30 h-5 w-5 rounded-full border-2" />
                        <span className="text-muted-foreground text-sm">
                          SSO Configuration Pending
                        </span>
                      </div>
                      {/* Complete Setup Link - owners only, outside the shell */}
                      {!shell && isDomainVerified && canManageOrganization(role) && (
                        <button
                          onClick={handleSSOConfiguration}
                          disabled={generatePortalLink.isPending}
                          className="cursor-pointer text-sm text-primary underline hover:text-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {generatePortalLink.isPending ? 'Opening...' : 'Complete setup'}
                        </button>
                      )}
                    </div>
                  )}
                  {!shell && (
                    <div className="bg-muted/50 flex items-center justify-between gap-2 rounded-md p-3">
                      <span className="text-muted-foreground text-sm">Directory Sync</span>
                      {canManageOrganization(role) && (
                        <button
                          onClick={handleDirectorySync}
                          disabled={generatePortalLink.isPending}
                          className="cursor-pointer text-sm text-primary underline hover:text-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {generatePortalLink.isPending ? 'Opening...' : 'Set up'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  // Show setup button if config doesn't exist (getConfig returns false)
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Shield className="mr-2 inline h-5 w-5" />
          Single Sign-On (SSO)
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          <p className="text-muted-foreground text-sm">
            Enhance your organization's security and streamline access with Single Sign-On. Connect
            your existing identity provider to manage user authentication centrally.
          </p>
          <div className="flex flex-col space-y-2">
            <div className="text-muted-foreground flex items-center text-sm">
              <ArrowRight className="mr-2 h-4 w-4" />
              Centralized user management
            </div>
            <div className="text-muted-foreground flex items-center text-sm">
              <ArrowRight className="mr-2 h-4 w-4" />
              Enhanced security with your identity provider
            </div>
            <div className="text-muted-foreground flex items-center text-sm">
              <ArrowRight className="mr-2 h-4 w-4" />
              Seamless user onboarding
            </div>
          </div>
          {shell ? (
            <p className="text-muted-foreground text-sm">
              SSO is not configured for this organization. Set it up from the Kilo web app.
            </p>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="w-full">
                  <Button onClick={handleSetupSSO} disabled={role !== 'owner'} className="w-full">
                    Set up SSO
                  </Button>
                </span>
              </TooltipTrigger>
              {role !== 'owner' && (
                <TooltipContent>
                  <p>Contact your organization administrator to set up SSO</p>
                </TooltipContent>
              )}
            </Tooltip>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
