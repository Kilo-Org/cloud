'use client';

import { useState } from 'react';
import { Loader2, AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import {
  useProfileOverview,
  useProfileVars,
  useProfileCommands,
  useProfileMcpServers,
  useProfileSkills,
  useProfileAgents,
  useProfileKiloCommands,
  useProfileInstructions,
  type useProfileMutations,
  type useCombinedProfileMutations,
} from '@/hooks/useCloudAgentProfiles';
import type { ProfileOwnerType } from '@kilocode/cloud-agent-profile';
import { OverviewTab } from './OverviewTab';
import { PROFILE_COLLECTION_TABS, getActiveProfileCollection } from './profile-tab-collections';
import { VarsTab } from './VarsTab';
import { CommandsTab } from './CommandsTab';
import { McpServersTab } from './McpServersTab';
import { SkillsTab } from './SkillsTab';
import { ProfileAgentsTab } from './ProfileAgentsTab';
import { KiloCommandsTab } from './KiloCommandsTab';
import { InstructionsTab } from './InstructionsTab';
import { ImportConfigTab } from './ImportConfigTab';
import { useCloudAgentSettingsCanManage } from '@/hooks/useCloudAgentSettings';

type ProfileDetailPaneProps = {
  profileId: string;
  ownerType: ProfileOwnerType;
  organizationId?: string;
  isEffectiveDefault: boolean;
  onProfileSelect?: () => void;
  onDelete: () => void;
  isDeleting: boolean;
  mutations:
    | ReturnType<typeof useProfileMutations>
    | ReturnType<typeof useCombinedProfileMutations>;
};

function TabLoading() {
  return (
    <div className="flex items-center justify-center p-8">
      <Loader2 className="h-5 w-5 animate-spin" />
    </div>
  );
}

function TabError({ message }: { message: string }) {
  return (
    <div className="text-destructive flex flex-col items-center justify-center gap-2 p-8 text-sm">
      <AlertCircle className="h-5 w-5" />
      {message}
    </div>
  );
}

export function ProfileDetailPane({
  profileId,
  ownerType,
  organizationId,
  isEffectiveDefault,
  onProfileSelect,
  onDelete,
  isDeleting,
  mutations,
}: ProfileDetailPaneProps) {
  const [activeTab, setActiveTab] = useState('overview');
  const activeCollection = getActiveProfileCollection(activeTab);
  const { data: overview, isLoading, error } = useProfileOverview(profileId, { organizationId });
  const varsQuery = useProfileVars(profileId, {
    organizationId,
    enabled: activeCollection === 'vars',
  });
  const commandsQuery = useProfileCommands(profileId, {
    organizationId,
    enabled: activeCollection === 'commands',
  });
  const mcpsQuery = useProfileMcpServers(profileId, {
    organizationId,
    enabled: activeCollection === 'mcpServers',
  });
  const skillsQuery = useProfileSkills(profileId, {
    organizationId,
    enabled: activeCollection === 'skills',
  });
  const agentsQuery = useProfileAgents(profileId, {
    organizationId,
    enabled: activeCollection === 'agents',
  });
  const kiloCommandsQuery = useProfileKiloCommands(profileId, {
    organizationId,
    enabled: activeCollection === 'kiloCommands',
  });
  const instructionsQuery = useProfileInstructions(profileId, {
    organizationId,
    enabled: activeCollection === 'instructions',
  });
  const { data: permissions } = useCloudAgentSettingsCanManage(
    ownerType === 'organization' ? { organizationId } : {}
  );
  // A personal profile is always editable by its owner; for an organization
  // profile the server rejects non-manager writes, so hide the controls too.
  // Defaults to editable while the permission query loads, matching the
  // repository-bindings dialog.
  const readOnly = ownerType === 'organization' && permissions?.canManage === false;

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div className="text-destructive flex h-full flex-col items-center justify-center gap-2 text-sm">
        <AlertCircle className="h-5 w-5" />
        Failed to load profile
      </div>
    );
  }

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex h-full min-w-0 flex-col">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-2.5">
        <h3 className="truncate text-sm font-semibold">{overview.name}</h3>
        {onProfileSelect && (
          <Button variant="outline" size="sm" onClick={onProfileSelect}>
            Use for next task
          </Button>
        )}
      </div>
      {readOnly && (
        <p className="text-muted-foreground shrink-0 border-b px-4 py-2 text-xs" role="note">
          Only organization owners and admins can edit this profile.
        </p>
      )}

      {/* Tabs */}
      <div className="shrink-0 overflow-x-auto border-b px-2 py-1">
        <TabsList aria-label="Profile configuration" className="w-max">
          {(
            [
              { id: 'overview', label: 'Overview', count: null },
              { id: PROFILE_COLLECTION_TABS.vars, label: 'Variables', count: overview.varCount },
              {
                id: PROFILE_COLLECTION_TABS.commands,
                label: 'Setup',
                count: overview.commandCount,
                title: 'Setup Commands',
              },
              {
                id: PROFILE_COLLECTION_TABS.kiloCommands,
                label: 'Slash Cmds',
                count: overview.kiloCommandCount,
                title: 'Slash Commands',
              },
              {
                id: PROFILE_COLLECTION_TABS.mcpServers,
                label: 'MCP',
                count: overview.mcpServerCount,
                title: 'MCP servers',
              },
              { id: PROFILE_COLLECTION_TABS.skills, label: 'Skills', count: overview.skillCount },
              { id: PROFILE_COLLECTION_TABS.agents, label: 'Agents', count: overview.agentCount },
              {
                id: PROFILE_COLLECTION_TABS.instructions,
                label: 'Instructions',
                count: overview.instructionCount,
              },
              { id: 'import', label: 'Import', count: null },
            ] as const
          ).map(tab => (
            <TabsTrigger
              key={tab.id}
              value={tab.id}
              title={'title' in tab ? tab.title : undefined}
              className="gap-1 text-xs pointer-coarse:min-h-11"
            >
              {tab.label}
              {tab.count !== null && (
                <span className="bg-muted text-muted-foreground rounded px-1 py-0.5 text-[10px] font-normal leading-none">
                  {tab.count}
                </span>
              )}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>

      {/* Tab content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <TabsContent value="overview" className="mt-0">
          <OverviewTab
            profile={overview}
            ownerType={ownerType}
            organizationId={organizationId}
            isEffectiveDefault={isEffectiveDefault}
            mutations={mutations}
            onDelete={onDelete}
            isDeleting={isDeleting}
            readOnly={readOnly}
          />
        </TabsContent>
        <TabsContent value={PROFILE_COLLECTION_TABS.vars} className="mt-0">
          {varsQuery.isLoading ? (
            <TabLoading />
          ) : varsQuery.error || !varsQuery.data ? (
            <TabError message="Failed to load variables" />
          ) : (
            <VarsTab
              profileId={profileId}
              organizationId={organizationId}
              vars={varsQuery.data}
              mutations={mutations}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
        <TabsContent value={PROFILE_COLLECTION_TABS.commands} className="mt-0">
          {commandsQuery.isLoading ? (
            <TabLoading />
          ) : commandsQuery.error || !commandsQuery.data ? (
            <TabError message="Failed to load setup commands" />
          ) : (
            <CommandsTab
              profileId={profileId}
              organizationId={organizationId}
              commands={commandsQuery.data}
              mutations={mutations}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
        <TabsContent value={PROFILE_COLLECTION_TABS.mcpServers} className="mt-0">
          {mcpsQuery.isLoading ? (
            <TabLoading />
          ) : mcpsQuery.error || !mcpsQuery.data ? (
            <TabError message="Failed to load MCP servers" />
          ) : (
            <McpServersTab
              profileId={profileId}
              organizationId={organizationId}
              mcpServers={mcpsQuery.data}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
        <TabsContent value={PROFILE_COLLECTION_TABS.skills} className="mt-0">
          {skillsQuery.isLoading ? (
            <TabLoading />
          ) : skillsQuery.error || !skillsQuery.data ? (
            <TabError message="Failed to load skills" />
          ) : (
            <SkillsTab
              profileId={profileId}
              organizationId={organizationId}
              skills={skillsQuery.data}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
        <TabsContent value={PROFILE_COLLECTION_TABS.agents} className="mt-0">
          {agentsQuery.isLoading ? (
            <TabLoading />
          ) : agentsQuery.error || !agentsQuery.data ? (
            <TabError message="Failed to load agents" />
          ) : (
            <ProfileAgentsTab
              profileId={profileId}
              organizationId={organizationId}
              agents={agentsQuery.data}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
        <TabsContent value={PROFILE_COLLECTION_TABS.kiloCommands} className="mt-0">
          {kiloCommandsQuery.isLoading ? (
            <TabLoading />
          ) : kiloCommandsQuery.error || !kiloCommandsQuery.data ? (
            <TabError message="Failed to load slash commands" />
          ) : (
            <KiloCommandsTab
              profileId={profileId}
              organizationId={organizationId}
              kiloCommands={kiloCommandsQuery.data}
              readOnly={readOnly}
            />
          )}
        </TabsContent>
        <TabsContent value={PROFILE_COLLECTION_TABS.instructions} className="mt-0">
          {instructionsQuery.isLoading ? (
            <TabLoading />
          ) : instructionsQuery.error || !instructionsQuery.data ? (
            <TabError message="Failed to load instructions" />
          ) : (
            <InstructionsTab instructions={instructionsQuery.data} />
          )}
        </TabsContent>
        <TabsContent value="import" className="mt-0">
          <ImportConfigTab
            key={profileId}
            profileId={profileId}
            organizationId={organizationId}
            readOnly={readOnly}
          />
        </TabsContent>
      </div>
    </Tabs>
  );
}
