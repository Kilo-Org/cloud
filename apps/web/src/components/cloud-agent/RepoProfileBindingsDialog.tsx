'use client';

import { useEffect, useState, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GitBranch, Plus, Loader2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { useTRPC } from '@/lib/trpc/utils';
import {
  useRepoBindings,
  useBindRepoMutation,
  useUnbindRepoMutation,
  useProfileMetadata,
  useCombinedProfileMetadata,
} from '@/hooks/useCloudAgentProfiles';
import { useCloudAgentSettingsCanManage } from '@/hooks/useCloudAgentSettings';
import { RepositoryPicker } from './RepositoryPicker';
import { parseRepositoryKey, type RepositoryOption } from './repo-picker-options';

type Repository = {
  id: number;
  name: string;
  fullName: string;
  private: boolean;
};

type RepoProfileBindingsDialogProps = {
  organizationId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function RepoProfileBindingsDialog({
  organizationId,
  open,
  onOpenChange,
}: RepoProfileBindingsDialogProps) {
  const trpc = useTRPC();
  const [isAdding, setIsAdding] = useState(false);
  const [selectedRepo, setSelectedRepo] = useState<string>('');
  const [selectedProfileId, setSelectedProfileId] = useState('');

  useEffect(() => {
    if (open) return;
    setIsAdding(false);
    setSelectedRepo('');
    setSelectedProfileId('');
  }, [open]);

  const { data: bindings, isLoading: isBindingsLoading } = useRepoBindings({
    organizationId,
    enabled: open,
  });

  const { data: permissions } = useCloudAgentSettingsCanManage({
    organizationId,
    enabled: open,
  });
  // Locked only once the server says so. While the query loads or if it fails,
  // the controls stay enabled and the server still rejects a non-manager.
  const canManage = permissions?.canManage !== false;

  const { data: personalProfiles } = useProfileMetadata({
    enabled: open && !organizationId,
  });
  const { data: combinedProfiles } = useCombinedProfileMetadata({
    organizationId: organizationId ?? '',
    enabled: open && !!organizationId,
  });

  const profiles = organizationId ? combinedProfiles?.orgProfiles : personalProfiles;

  const { data: githubRepoData, isLoading: isLoadingGitHubRepos } = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({
          forceRefresh: false,
        })),
    enabled: open && isAdding,
  });

  const { data: gitlabRepoData, isLoading: isLoadingGitLabRepos } = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitLabRepositories.queryOptions({
          forceRefresh: false,
        })),
    enabled: open && isAdding,
  });

  const isLoadingRepos = isLoadingGitHubRepos || isLoadingGitLabRepos;

  const githubRepositories = (githubRepoData?.repositories || []) as Repository[];
  const gitlabRepositories = (gitlabRepoData?.repositories || []) as Repository[];

  const unifiedRepositories = useMemo<RepositoryOption[]>(() => {
    const github = githubRepositories.map(repo => ({
      id: repo.id,
      fullName: repo.fullName,
      private: repo.private,
      platform: 'github' as const,
    }));
    const gitlab = gitlabRepositories.map(repo => ({
      id: repo.id,
      fullName: repo.fullName,
      private: repo.private,
      platform: 'gitlab' as const,
    }));
    return [...github, ...gitlab];
  }, [githubRepositories, gitlabRepositories]);

  const hasMultiplePlatforms = githubRepositories.length > 0 && gitlabRepositories.length > 0;

  const bindRepo = useBindRepoMutation(organizationId);
  const unbindRepo = useUnbindRepoMutation(organizationId);

  const handleRepoSelect = (repoKey: string) => {
    const { platform, fullName } = parseRepositoryKey(repoKey);
    setSelectedRepo(`${platform}:${fullName}`);
  };

  const handleAdd = () => {
    if (!selectedRepo || !selectedProfileId) return;

    const { platform, fullName } = parseRepositoryKey(selectedRepo);
    const repo = unifiedRepositories.find(r => r.fullName === fullName && r.platform === platform);
    if (!repo) return;

    bindRepo.mutate(
      {
        organizationId,
        profileId: selectedProfileId,
        repoFullName: fullName,
        platform: repo.platform,
      },
      {
        onSuccess: () => {
          toast.success(`Default profile set for "${fullName}"`);
          setSelectedRepo('');
          setSelectedProfileId('');
          setIsAdding(false);
        },
        onError: () => {
          toast.error('Failed to set default profile');
        },
      }
    );
  };

  const handleCancel = () => {
    setSelectedRepo('');
    setSelectedProfileId('');
    setIsAdding(false);
  };

  const handleUnbind = (repoFullName: string, repoPlatform: string) => {
    unbindRepo.mutate(
      {
        organizationId,
        repoFullName,
        platform: repoPlatform === 'gitlab' ? 'gitlab' : 'github',
      },
      {
        onSuccess: () => {
          toast.success(`Default profile removed for "${repoFullName}"`);
        },
        onError: () => {
          toast.error('Failed to remove default profile');
        },
      }
    );
  };

  const _selectedRepoData = selectedRepo
    ? unifiedRepositories.find(r => `${r.platform}:${r.fullName}` === selectedRepo)
    : undefined;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setIsAdding(false);
      setSelectedRepo('');
      setSelectedProfileId('');
    }
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[550px]">
        <DialogHeader>
          <DialogTitle>Default Profiles for Repos</DialogTitle>
          <DialogDescription>
            Set a default profile for specific repositories. When you start a session for a repo
            listed here, its profile will be applied automatically.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[50vh] overflow-y-auto py-4">
          {!canManage && (
            <p className="text-muted-foreground mb-4 text-sm" role="note">
              Only organization owners and admins can change repository defaults.
            </p>
          )}
          {isBindingsLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>
          ) : (
            <div className="space-y-4">
              {/* Add binding form */}
              {isAdding && (
                <div className="space-y-3 rounded-lg border p-3">
                  <div className="flex items-start gap-2">
                    <RepositoryPicker
                      repositories={unifiedRepositories}
                      hasMultiplePlatforms={hasMultiplePlatforms}
                      selectedRepo={selectedRepo}
                      onSelect={handleRepoSelect}
                      isLoading={isLoadingRepos}
                    />

                    {/* Profile selector */}
                    <Select value={selectedProfileId} onValueChange={setSelectedProfileId}>
                      <SelectTrigger className="w-[160px] shrink-0">
                        <SelectValue placeholder="Select profile" />
                      </SelectTrigger>
                      <SelectContent>
                        {profiles?.map(p => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                            {p.isDefault ? ' (default)' : ''}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={handleCancel}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      disabled={!selectedRepo || !selectedProfileId || bindRepo.isPending}
                      onClick={handleAdd}
                    >
                      {bindRepo.isPending ? (
                        <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                      ) : null}
                      Add
                    </Button>
                  </div>
                </div>
              )}

              {/* Existing bindings list */}
              {!bindings || bindings.length === 0 ? (
                <div className="py-8 text-center">
                  <p className="text-muted-foreground">No defaults configured</p>
                  <p className="text-muted-foreground mt-1 text-sm">
                    Add a default to automatically apply a profile when starting sessions for a
                    repo.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {bindings.map(binding => (
                    <div
                      key={`${binding.platform}:${binding.repoFullName}`}
                      className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5"
                    >
                      <div className="flex items-center gap-2 overflow-hidden">
                        <GitBranch className="text-muted-foreground h-4 w-4 shrink-0" />
                        <span className="truncate text-sm font-medium">{binding.repoFullName}</span>
                        <Badge variant="secondary" className="shrink-0 text-[10px]">
                          {binding.platform === 'gitlab' ? 'GL' : 'GH'}
                        </Badge>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="text-muted-foreground truncate text-sm">
                          {binding.profileName}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove default profile for ${binding.repoFullName}`}
                          className="text-destructive hover:text-destructive h-7 w-7 shrink-0"
                          disabled={unbindRepo.isPending || !canManage}
                          onClick={() => handleUnbind(binding.repoFullName, binding.platform)}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="flex justify-between sm:justify-between">
          {!isAdding && (
            <Button
              variant="outline"
              disabled={!canManage}
              onClick={() => {
                setSelectedRepo('');
                setSelectedProfileId('');
                setIsAdding(true);
              }}
            >
              <Plus className="mr-2 h-4 w-4" />
              Add default
            </Button>
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
