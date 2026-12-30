'use client';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog';
import { useConfirm } from '@/components/ui/confirm';
import { Shield, Loader2, CheckCircle, X, Plus, Trash2 } from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { toast } from 'sonner';
import { LoadingCard } from '@/components/LoadingCard';
import { ErrorCard } from '@/components/ErrorCard';
import {
  useOrganizationWithMembers,
  useAddOrganizationSsoDomain,
  useRemoveOrganizationSsoDomain,
} from '@/app/api/organizations/hooks';
import { useState } from 'react';

type OrganizationWorkOSCardProps = {
  organizationId: string;
  initialPlan?: string;
};

function useOrganizationSSOConfig(organizationId: string, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(trpc.organizations.sso.getConfig.queryOptions({ organizationId }, { enabled }));
}

function useCreateSSOConfig() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.sso.createConfig.mutationOptions({
      onSuccess: (data, variables) => {
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.sso.getConfig.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        toast.success('Organization enrolled in WorkOS successfully');
      },
      onError: error => {
        toast.error(error.message || 'Failed to enroll organization in WorkOS');
      },
    })
  );
}

function useDeleteSSOConfig() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.sso.deleteConfig.mutationOptions({
      onSuccess: (data, variables) => {
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.sso.getConfig.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        // The delete also releases the organization's SSO domain, which this card reads from the
        // organization record.
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.withMembers.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        toast.success('SSO configuration deleted successfully');
      },
      onError: error => {
        toast.error(error.message || 'Failed to delete SSO configuration');
      },
    })
  );
}

type SsoDomainsEditorProps = {
  organizationId: string;
  domains: readonly string[];
};

function SsoDomainsEditor({ organizationId, domains }: SsoDomainsEditorProps) {
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [newDomain, setNewDomain] = useState('');

  const addSsoDomain = useAddOrganizationSsoDomain();
  const removeSsoDomain = useRemoveOrganizationSsoDomain();
  const confirm = useConfirm();

  const handleAdd = () => {
    if (!newDomain.trim()) {
      toast.error('Domain cannot be empty');
      return;
    }

    addSsoDomain.mutate(
      { organizationId, domain: newDomain.trim() },
      {
        onSuccess: () => {
          toast.success('SSO domain added successfully');
          setIsAddDialogOpen(false);
          setNewDomain('');
        },
        onError: error => {
          toast.error(error.message || 'Failed to add SSO domain');
        },
      }
    );
  };

  const handleRemove = async (domain: string) => {
    const confirmed = await confirm({
      title: 'Remove the SSO domain?',
      description: `Users at ${domain} will no longer be required to authenticate through this organization's SSO. This action cannot be undone.`,
      confirmLabel: 'Remove domain',
      destructive: true,
    });
    if (!confirmed) return;

    removeSsoDomain.mutate(
      { organizationId, domain },
      {
        onSuccess: () => {
          toast.success('SSO domain removed successfully');
        },
        onError: error => {
          toast.error(error.message || 'Failed to remove SSO domain');
        },
      }
    );
  };

  return (
    <div className="space-y-2">
      {domains.length === 0 ? (
        <p className="text-muted-foreground text-sm">Not set</p>
      ) : (
        <ul className="space-y-1">
          {domains.map(domain => (
            <li key={domain} className="flex items-center gap-2">
              <span className="font-mono text-sm">{domain}</span>
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive h-6 w-6 p-0"
                aria-label={`Remove SSO domain ${domain}`}
                disabled={removeSsoDomain.isPending}
                onClick={() => void handleRemove(domain)}
              >
                <X className="h-3 w-3" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
        <DialogTrigger asChild>
          <Button variant="outline" size="sm">
            <Plus className="mr-2 h-3 w-3" />
            Add domain
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add SSO Domain</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label className="text-sm font-medium">Domain</label>
              <Input
                value={newDomain}
                onChange={e => setNewDomain(e.target.value)}
                placeholder="example.com"
                className="mt-1"
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setIsAddDialogOpen(false)}
              disabled={addSsoDomain.isPending}
            >
              Cancel
            </Button>
            <Button onClick={handleAdd} disabled={addSsoDomain.isPending}>
              {addSsoDomain.isPending ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Adding...
                </>
              ) : (
                'Add'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function OrganizationWorkOSCard({
  organizationId,
  initialPlan,
}: OrganizationWorkOSCardProps) {
  const { data: organization, isLoading: orgLoading } = useOrganizationWithMembers(organizationId);
  const effectivePlan = organization?.plan ?? initialPlan;
  const {
    data: ssoConfig,
    isLoading: ssoLoading,
    error,
  } = useOrganizationSSOConfig(organizationId, effectivePlan === 'enterprise');
  const createConfig = useCreateSSOConfig();
  const deleteConfig = useDeleteSSOConfig();
  const confirm = useConfirm();

  const handleEnrollInWorkOS = () => {
    createConfig.mutate({ organizationId });
  };

  const handleDeleteSSO = async () => {
    if (
      await confirm({
        title: 'Delete the SSO configuration?',
        description:
          "This permanently removes the WorkOS SSO configuration and releases this organization's SSO domain. This cannot be undone.",
        confirmLabel: 'Delete configuration',
        destructive: true,
      })
    ) {
      deleteConfig.mutate({ organizationId });
    }
  };

  // Only show the card for enterprise-plan organizations (eligible for WorkOS)
  if (effectivePlan !== 'enterprise') {
    return null;
  }

  if (orgLoading || ssoLoading) {
    return (
      <LoadingCard
        title="WorkOS Integration"
        description="Loading WorkOS configuration..."
        rowCount={2}
      />
    );
  }

  if (error) {
    return (
      <ErrorCard
        title="WorkOS Integration"
        description="Failed to load WorkOS configuration"
        error={error}
        onRetry={() => window.location.reload()}
      />
    );
  }

  if (ssoConfig && typeof ssoConfig === 'object') {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <Shield className="mr-2 inline h-5 w-5" />
            WorkOS Integration
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <CheckCircle className="h-5 w-5 text-green-600" />
              <span className="text-sm font-medium text-green-700">
                Organization enrolled in WorkOS
              </span>
            </div>

            <div className="space-y-2">
              {ssoConfig.kind === 'configuration' && (
                <>
                  <div>
                    <label className="text-muted-foreground text-sm font-medium">
                      WorkOS Organization ID
                    </label>
                    <p className="font-mono text-sm">{ssoConfig.workosOrganization.id}</p>
                  </div>

                  <div>
                    <label className="text-muted-foreground text-sm font-medium">
                      Organization Name
                    </label>
                    <p className="text-sm">{ssoConfig.workosOrganization.name}</p>
                  </div>
                </>
              )}

              <div>
                <label className="text-muted-foreground text-sm font-medium">Domain Verified</label>
                <p className="text-sm">
                  {ssoConfig.isDomainVerified ? (
                    <span className="text-green-600">Yes</span>
                  ) : (
                    <span className="text-yellow-600">Pending</span>
                  )}
                </p>
              </div>

              <div>
                <label className="text-muted-foreground text-sm font-medium">SSO Configured</label>
                <p className="text-sm">
                  {ssoConfig.hasConnection ? (
                    <span className="text-green-600">Yes</span>
                  ) : (
                    <span className="text-yellow-600">Pending</span>
                  )}
                </p>
              </div>

              {ssoConfig.kind === 'configuration' &&
                ssoConfig.workosOrganization.domains.length > 0 && (
                  <div>
                    <label className="text-muted-foreground text-sm font-medium">
                      Configured Domains
                    </label>
                    <ul className="space-y-1 text-sm">
                      {ssoConfig.workosOrganization.domains.map(domain => (
                        <li key={domain.domain} className="flex items-center gap-2">
                          <span>{domain.domain}</span>
                          <span
                            className={`rounded px-2 py-1 text-xs ${
                              domain.state === 'verified'
                                ? 'bg-green-100 text-green-800'
                                : domain.state === 'pending'
                                  ? 'bg-yellow-100 text-yellow-800'
                                  : 'bg-gray-100 text-gray-800'
                            }`}
                          >
                            {domain.state}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

              <div>
                <label className="text-muted-foreground text-sm font-medium">
                  Organization SSO Domains
                </label>
                {ssoConfig.kind === 'configuration' ? (
                  <SsoDomainsEditor
                    organizationId={organizationId}
                    domains={organization?.sso_domains ?? []}
                  />
                ) : (
                  <p className="text-sm">
                    {organization?.sso_domains.length ? (
                      <span className="font-mono">{organization.sso_domains.join(', ')}</span>
                    ) : (
                      <span className="text-muted-foreground">Not set</span>
                    )}
                  </p>
                )}
              </div>
            </div>

            {/* Admin Controls */}
            <div className="space-y-4 border-t pt-4">
              {ssoConfig.kind === 'configuration' && (
                <Button
                  onClick={handleDeleteSSO}
                  disabled={deleteConfig.isPending}
                  variant="destructive"
                  size="sm"
                  className="w-full"
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {deleteConfig.isPending ? 'Deleting...' : 'Delete SSO Configuration'}
                </Button>
              )}

              {/* Debug Info */}
              <details>
                <summary className="text-muted-foreground cursor-pointer text-sm">
                  View Configuration Details (Admin Only)
                </summary>
                <div className="bg-muted mt-2 rounded-md p-4">
                  <pre className="overflow-auto text-xs">{JSON.stringify(ssoConfig, null, 2)}</pre>
                </div>
              </details>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <Shield className="mr-2 inline h-5 w-5" />
          WorkOS Integration
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-sm font-medium">Configure SSO Integration</p>
            <ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-sm">
              <li>
                Click the button below to{' '}
                <code className="bg-muted rounded px-1">Enroll in WorkOS</code>.
              </li>
              <li>Copy the email of this organization's owner.</li>
              <li>
                Navigate to{' '}
                <a
                  href="https://dashboard.workos.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary underline"
                >
                  https://dashboard.workos.com/
                </a>
                .
              </li>
              <li>
                Go to the <code className="bg-muted rounded px-1">Production</code> section and
                click <code className="bg-muted rounded px-1">Organizations.</code>
              </li>
              <li>
                Under this organization name, click{' '}
                <code className="bg-muted rounded px-1">Manage</code> and{' '}
                <code className="bg-muted rounded px-1">Invite Admin</code>.
              </li>
              <li>Click only the top two (Domain Verification and SSO).</li>
              <li>Copy the link and email to the admin.</li>
              <li>Once they have activated the domain, add it under Organization SSO Domains.</li>
            </ol>
          </div>

          <div className="space-y-2">
            <div>
              <label className="text-muted-foreground text-sm font-medium">
                Organization SSO Domains
              </label>
              <SsoDomainsEditor
                organizationId={organizationId}
                domains={organization?.sso_domains ?? []}
              />
            </div>
          </div>

          <Button
            onClick={handleEnrollInWorkOS}
            disabled={createConfig.isPending}
            className="w-full"
          >
            {createConfig.isPending ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Enrolling in WorkOS...
              </>
            ) : (
              'Enroll in WorkOS'
            )}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
