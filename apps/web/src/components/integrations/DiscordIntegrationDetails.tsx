'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { CheckCircle2, XCircle, MessageSquare, Settings, ExternalLink, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useEffect, useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { IS_DEVELOPMENT } from '@kilocode/web-shared/lib/constants';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { useConfirm } from '@/components/ui/confirm';
import { resolveConnectionErrorMessage } from '@/components/integrations/connection-error-message';

const discordConnectionErrorMessages: Record<string, string> = {
  bot_not_in_server:
    'The Kilo bot is not in that Discord server, so nothing was saved. Connect again and add the bot to the server.',
};

function getDiscordConnectionErrorMessage(error: string): string {
  return resolveConnectionErrorMessage(
    discordConnectionErrorMessages,
    error,
    `Connection failed: ${error}`
  );
}

type DiscordIntegrationDetailsProps = {
  organizationId?: string;
  success?: boolean;
  error?: string;
};

export function DiscordIntegrationDetails({
  organizationId,
  success,
  error,
}: DiscordIntegrationDetailsProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const input = organizationId ? { organizationId } : undefined;

  // Fetch Discord installation status
  const {
    data: installationData,
    isLoading,
    refetch,
  } = useQuery(trpc.discord.getInstallation.queryOptions(input));

  // Only fetch the model catalog when an installation is actually shown.
  const showModelSelector = Boolean(
    !isLoading && installationData?.installed && installationData.installation
  );

  // Fetch models for the model selector
  const { data: openRouterModels, isLoading: isLoadingModels } = useModelSelectorList(
    organizationId,
    showModelSelector,
    'shared_services'
  );

  const modelOptions = useMemo<ModelOption[]>(() => {
    if (!showModelSelector) return [];
    return (
      openRouterModels?.data.map(model => ({
        id: model.id,
        name: modelNameWithRetirement(model),
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
      })) ?? []
    );
  }, [openRouterModels, showModelSelector]);

  // Track selected model
  const [selectedModel, setSelectedModel] = useState<string>('');

  // Initialize selected model from installation data
  useEffect(() => {
    if (installationData?.installation?.modelSlug) {
      setSelectedModel(installationData.installation.modelSlug);
    }
  }, [installationData?.installation?.modelSlug]);

  const uninstallApp = useMutation(
    trpc.discord.uninstallApp.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.discord.getInstallation.queryKey(input),
        });
      },
    })
  );

  const testConnection = useMutation(trpc.discord.testConnection.mutationOptions());

  const updateModel = useMutation(
    trpc.discord.updateModel.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.discord.getInstallation.queryKey(input),
        });
      },
    })
  );

  const devRemoveDbRowOnly = useMutation(
    trpc.discord.devRemoveDbRowOnly.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.discord.getInstallation.queryKey(input),
        });
      },
    })
  );

  // Show success/error toasts
  useEffect(() => {
    if (success) {
      toast.success('Discord connected successfully!');
    }
    if (error) {
      toast.error(getDiscordConnectionErrorMessage(error));
    }
  }, [success, error]);

  const handleModelChange = (modelSlug: string) => {
    const previousModel = selectedModel;
    setSelectedModel(modelSlug);
    updateModel.mutate(
      { modelSlug, organizationId },
      {
        onSuccess: result => {
          if (result.success) {
            toast.success('Model updated successfully');
          } else {
            setSelectedModel(previousModel);
            toast.error('Failed to update model', {
              description: result.error,
            });
          }
        },
        onError: err => {
          setSelectedModel(previousModel);
          toast.error('Failed to update model', {
            description: err.message,
          });
        },
      }
    );
  };

  const handleUninstall = async () => {
    if (
      await confirm({
        title: 'Disconnect Discord?',
        description:
          'The Kilo bot leaves your Discord server and Kilo stops responding there. You can reconnect later.',
        confirmLabel: 'Disconnect',
        destructive: true,
      })
    ) {
      uninstallApp.mutate(input, {
        onSuccess: async () => {
          toast.success('Discord disconnected');
          await refetch();
        },
        onError: err => {
          toast.error('Failed to disconnect Discord', {
            description: err.message,
          });
        },
      });
    }
  };

  const handleDevRemoveDbRowOnly = async () => {
    if (
      await confirm({
        title: 'Remove database row?',
        description: 'This removes the database row but keeps the Discord bot in the server.',
        confirmLabel: 'Remove row',
        destructive: true,
      })
    ) {
      devRemoveDbRowOnly.mutate(input, {
        onSuccess: async () => {
          toast.success('Database row removed (Discord bot still in server)');
          await refetch();
        },
        onError: err => {
          toast.error('Failed to remove database row', {
            description: err.message,
          });
        },
      });
    }
  };

  const handleTestConnection = () => {
    testConnection.mutate(input, {
      onSuccess: result => {
        if (result.success) {
          toast.success('Connection test successful!');
        } else {
          toast.error('Connection test failed', {
            description: result.error,
          });
        }
      },
      onError: err => {
        toast.error('Connection test failed', {
          description: err.message,
        });
      },
    });
  };

  if (isLoading) {
    return (
      <Card>
        <CardContent className="pt-6">
          <div className="animate-pulse space-y-4">
            <div className="bg-muted h-20 rounded" />
            <div className="bg-muted h-32 rounded" />
          </div>
        </CardContent>
      </Card>
    );
  }

  const isInstalled = installationData?.installed;
  const installation = installationData?.installation;

  return (
    <div className="space-y-6">
      {/* Installation Status Card */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <MessageSquare className="h-5 w-5" />
                Discord Integration
              </CardTitle>
              <CardDescription>
                Create PRs, debug code, ask questions about your repos, etc. directly from Discord
              </CardDescription>
            </div>
            {isInstalled ? (
              <Badge variant="default" className="flex items-center gap-1">
                <CheckCircle2 className="h-3 w-3" />
                Connected
              </Badge>
            ) : (
              <Badge variant="secondary" className="flex items-center gap-1">
                <XCircle className="h-3 w-3" />
                Not Connected
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {isInstalled && installation ? (
            <>
              {/* Installation Details */}
              <div className="space-y-3 rounded-lg border p-4">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">Server:</span>
                  <span className="text-sm">{installation.guildName}</span>
                </div>
                {installation.scopes && installation.scopes.length > 0 && (
                  <div className="space-y-2">
                    <span className="text-sm font-medium">Permissions:</span>
                    <div className="flex flex-wrap gap-2">
                      {installation.scopes.map((scope: string) => (
                        <Badge key={scope} variant="secondary" className="text-xs">
                          {scope}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">Connected:</span>
                  <span className="text-sm">
                    {installation.installedAt
                      ? new Date(installation.installedAt).toLocaleDateString()
                      : 'Unknown'}
                  </span>
                </div>
              </div>

              {/* Model Selection */}
              <div className="space-y-3 rounded-lg border p-4">
                <ModelCombobox
                  label="AI Model"
                  helperText="Select the AI model to use when responding to Discord messages"
                  models={modelOptions}
                  value={selectedModel}
                  onValueChange={handleModelChange}
                  isLoading={isLoadingModels}
                  placeholder="Select a model"
                />
              </div>

              {/* Actions */}
              <div className="flex flex-wrap gap-3">
                <Button
                  variant="outline"
                  onClick={handleTestConnection}
                  disabled={testConnection.isPending}
                >
                  {testConnection.isPending ? 'Testing...' : 'Test Connection'}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    window.open(
                      'https://discord.com/developers/applications',
                      '_blank',
                      'noopener,noreferrer'
                    );
                  }}
                >
                  <Settings className="mr-2 h-4 w-4" />
                  Manage in Discord
                  <ExternalLink className="ml-2 h-3 w-3" />
                </Button>
                <Button
                  variant="destructive"
                  onClick={handleUninstall}
                  disabled={uninstallApp.isPending}
                >
                  {uninstallApp.isPending ? 'Disconnecting...' : 'Disconnect'}
                </Button>
                {IS_DEVELOPMENT && (
                  <Button
                    variant="outline"
                    onClick={handleDevRemoveDbRowOnly}
                    disabled={devRemoveDbRowOnly.isPending}
                    className="border-yellow-500 text-yellow-500 hover:bg-yellow-500/10"
                    title="Dev only: Remove DB row without revoking Discord token"
                  >
                    <Trash2 className="mr-2 h-4 w-4" />
                    {devRemoveDbRowOnly.isPending ? 'Removing...' : 'Dev: Remove DB Only'}
                  </Button>
                )}
              </div>
            </>
          ) : (
            <>
              {/* Discord integration is no longer available for new installs */}
              <Alert>
                <AlertDescription>
                  The Discord integration is no longer available for new installations. Please use
                  the Slack integration instead.
                </AlertDescription>
              </Alert>
              {installation ? (
                // Disconnect is also offered for a connection that is not
                // active: the action ends the bot's membership in the server.
                <div className="space-y-3 rounded-lg border p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Server:</span>
                    <span className="text-sm">{installation.guildName}</span>
                  </div>
                  <p className="text-muted-foreground text-sm">
                    This connection is not active. Disconnect to remove the Kilo bot from the
                    server.
                  </p>
                  <Button
                    variant="destructive"
                    onClick={handleUninstall}
                    disabled={uninstallApp.isPending}
                  >
                    {uninstallApp.isPending ? 'Disconnecting...' : 'Disconnect'}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
