import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { SettingsSection } from '@/components/organization/settings-form-sections';
import { QueryError } from '@/components/query-error';
import { ConfigureRow } from '@/components/ui/configure-row';
import { useConfirmDialog } from '@/components/ui/dialog';
import { History, Plug, SearchX } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Text } from '@/components/ui/text';
import {
  useDeleteOrgMcpGuardrail,
  useOrgMcpGuardrails,
  useSetOrgMcpGuardrailEnforcement,
} from '@/lib/hooks/use-org-mcp-guardrails-queries';
import {
  guardrailMatchesSearch,
  mcpEnforcementRequiresBlockAllConfirmation,
  mcpGuardrailIdentity,
  type OrgMcpEnforcement,
  type OrgMcpGuardrail,
} from '@/lib/organization/mcp-guardrails';

const MCP_CONNECTIONS_PATH = '/(app)/(tabs)/(3_profile)/organization/mcp-connections' as const;

function McpSkillGuardrailsSkeleton() {
  return (
    <View className="gap-6">
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <RowGroup>
          <RowSkeleton trailing="switch" />
          <RowSkeleton trailing="switch" />
        </RowGroup>
      </View>
      <View className="gap-3">
        <SectionHeaderSkeleton />
        <RowGroup>
          <RowSkeleton trailing="switch" />
        </RowGroup>
      </View>
    </View>
  );
}

function AllowedMcpServersEmpty({ auditMode }: Readonly<{ auditMode: boolean }>) {
  const { t } = useTranslation();
  const title = auditMode
    ? t('organizationGuardrails.mcpServersEmptyAuditTitle')
    : t('organizationGuardrails.mcpServersEmptyBlockTitle');
  const description = auditMode
    ? t('organizationGuardrails.mcpServersEmptyAuditDescription')
    : t('organizationGuardrails.mcpServersEmptyBlockDescription');
  return (
    <EmptyState
      icon={auditMode ? Plug : SearchX}
      title={title}
      description={description}
      align="start"
      placement="top"
      inset="none"
    />
  );
}

/**
 * The organization's MCP server allow list, MCP enforcement and skill
 * guardrails. The server owns one configuration; this section reads it and
 * renders its loading, error and empty states inside the guardrails screen.
 */
export function McpSkillGuardrailsSection({
  organizationId,
}: Readonly<{ organizationId: string }>) {
  const { t } = useTranslation();
  const router = useRouter();
  const { confirm, dialog } = useConfirmDialog();
  const query = useOrgMcpGuardrails(organizationId, true);
  const setEnforcement = useSetOrgMcpGuardrailEnforcement(organizationId);
  const removeGuardrail = useDeleteOrgMcpGuardrail(organizationId);
  const [search, setSearch] = useState('');

  if (query.isPending) {
    return <McpSkillGuardrailsSkeleton />;
  }
  if (query.isError && query.data == null) {
    return (
      <QueryError
        compact
        placement="top"
        inset="none"
        message={t('organizationGuardrails.mcpLoadError')}
        onRetry={() => void query.refetch()}
        isRetrying={query.isFetching}
      />
    );
  }
  const data = query.data;

  const enforcement = data.enforcement.mcp;
  const skill = data.enforcement.skill;
  const pending = setEnforcement.isPending ? setEnforcement.variables : undefined;
  const currentMcp: OrgMcpEnforcement = pending?.type === 'mcp' ? pending.enforcement : enforcement;
  const currentSkill =
    pending?.type === 'skill'
      ? { enabled: pending.enabled, scanBeforeUse: pending.scanBeforeUse }
      : skill;
  const guardrails = data.guardrails;
  const visibleGuardrails = guardrails.filter(guardrail =>
    guardrailMatchesSearch(guardrail, search)
  );
  const auditMode = currentMcp === 'shadow';

  const saveMcp = (next: OrgMcpEnforcement) => {
    setEnforcement.mutate({ organizationId, type: 'mcp', enforcement: next });
  };
  const saveSkill = (next: { enabled: boolean; scanBeforeUse: boolean }) => {
    setEnforcement.mutate({ organizationId, type: 'skill', ...next });
  };
  const onAuditModeChange = (nextAuditMode: boolean) => {
    if (
      mcpEnforcementRequiresBlockAllConfirmation({
        enforcement: currentMcp,
        nextAuditMode,
        allowedCount: guardrails.length,
      })
    ) {
      confirm({
        title: t('organizationGuardrails.mcpBlockAllTitle'),
        message: t('organizationGuardrails.mcpBlockAllMessage'),
        confirmLabel: t('organizationGuardrails.mcpBlockAllConfirm'),
        onConfirm: () => {
          saveMcp('enforce');
        },
      });
      return;
    }
    saveMcp(nextAuditMode ? 'shadow' : 'enforce');
  };
  const confirmRemove = (guardrail: OrgMcpGuardrail) => {
    confirm({
      title: t('organizationGuardrails.removeMcpTitle', { name: guardrail.name }),
      message: t('organizationGuardrails.removeMcpMessage'),
      confirmLabel: t('organizationGuardrails.removeMcpConfirm'),
      onConfirm: () => {
        removeGuardrail.mutate({ organizationId, guardrailId: guardrail.id });
      },
    });
  };
  const renderAllowedServers = () => {
    if (guardrails.length === 0) {
      return <AllowedMcpServersEmpty auditMode={auditMode} />;
    }
    if (visibleGuardrails.length === 0) {
      return (
        <EmptyState
          icon={SearchX}
          title={t('organizationGuardrails.mcpServersNoMatchesTitle')}
          description={t('organizationGuardrails.mcpServersNoMatchesDescription')}
          align="start"
          placement="top"
          inset="none"
        />
      );
    }
    return (
      <RowGroup>
        {visibleGuardrails.map(guardrail => (
          <RowFrame
            key={guardrail.id}
            title={guardrail.name}
            subtitle={{
              text: mcpGuardrailIdentity(guardrail.config),
              face: 'mono',
              ellipsizeMode: 'middle',
            }}
            secondSubtitle={
              guardrail.description ? { text: guardrail.description, numberOfLines: 2 } : undefined
            }
            trailing={{
              kind: 'action',
              label: t('common.remove'),
              tone: 'neutral',
              accessibilityLabel: t('organizationGuardrails.removeMcpLabel', {
                name: guardrail.name,
              }),
              disabled:
                removeGuardrail.isPending && removeGuardrail.variables.guardrailId === guardrail.id,
              onPress: () => {
                confirmRemove(guardrail);
              },
            }}
          />
        ))}
      </RowGroup>
    );
  };

  return (
    <View className="gap-6">
      <SettingsSection
        title={t('organizationGuardrails.mcpTitle')}
        description={t('organizationGuardrails.mcpDescription')}
        enabled={currentMcp !== 'off'}
        switchDisabled={setEnforcement.isPending}
        onEnabledChange={next => {
          saveMcp(next ? 'shadow' : 'off');
        }}
      >
        <View className="gap-6">
          <RowGroup>
            <PreferenceRow
              title={t('organizationGuardrails.mcpAuditMode')}
              subtitle={t('organizationGuardrails.mcpAuditModeDescription')}
              value={auditMode}
              disabled={setEnforcement.isPending}
              onValueChange={onAuditModeChange}
            />
          </RowGroup>

          <Section label={t('organizationGuardrails.allowedMcpServers')}>
            <Text variant="muted">{t('organizationGuardrails.allowedMcpServersDescription')}</Text>
            {guardrails.length > 0 ? (
              <SearchField
                placeholder={t('organizationGuardrails.searchAllowedMcpServers')}
                hasText={search !== ''}
                onChangeText={setSearch}
              />
            ) : null}
            {renderAllowedServers()}
          </Section>

          <RowGroup>
            <ConfigureRow
              icon={History}
              title={t('organizationGuardrails.mcpConnections.title')}
              subtitle={t('organizationGuardrails.mcpConnections.description')}
              subtitleNumberOfLines={2}
              onPress={() => {
                router.push(MCP_CONNECTIONS_PATH);
              }}
            />
          </RowGroup>
        </View>
      </SettingsSection>

      <SettingsSection
        title={t('organizationGuardrails.skillTitle')}
        description={t('organizationGuardrails.skillDescription')}
        enabled={currentSkill.enabled}
        switchDisabled={setEnforcement.isPending}
        onEnabledChange={next => {
          saveSkill({ enabled: next, scanBeforeUse: currentSkill.scanBeforeUse });
        }}
      >
        <RowGroup>
          <PreferenceRow
            title={t('organizationGuardrails.skillScanTitle')}
            subtitle={t('organizationGuardrails.skillScanDescription')}
            value={currentSkill.scanBeforeUse}
            disabled={setEnforcement.isPending}
            onValueChange={next => {
              saveSkill({ enabled: true, scanBeforeUse: next });
            }}
          />
        </RowGroup>
      </SettingsSection>
      {dialog}
    </View>
  );
}
