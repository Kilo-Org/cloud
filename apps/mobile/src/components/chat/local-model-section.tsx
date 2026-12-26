import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Text } from '@/components/ui/text';
import { type LocalModelStatus, useLocalModels } from '@/lib/chat/local-models';
import { nativeAvailabilityKey } from '@/lib/chat/native-model-error';
import { toolDisplayName } from '@/lib/chat/tool-display-name';
import { useOfferedTools } from '@/lib/chat/use-offered-tools';
import { useOrganization } from '@/lib/organization-context';

import { BackendProviderChoice, type ProviderSelection } from './backend-provider-choices';
import { ModelDownloadControl } from './model-download-control';

function LocalModelRow({
  status,
  ...selection
}: Readonly<{ status: LocalModelStatus }> & ProviderSelection) {
  const { t } = useTranslation();
  const { availability, toolUse } = status;
  let statusKey: string | undefined = 'modelChat.localModels.notAvailable';
  if (availability === undefined) {
    statusKey = 'modelChat.localModels.checking';
  } else if (availability.status === 'available') {
    statusKey = 'modelChat.localModels.ready';
  } else if (availability.status !== 'unavailable') {
    // A model the system can still fetch is not "not available": its reason line says so.
    statusKey = undefined;
  }
  const reasonKey =
    availability === undefined ? undefined : nativeAvailabilityKey(availability, status.provider);
  return (
    <View className="gap-1 rounded-xl border border-border p-4">
      <BackendProviderChoice
        {...selection}
        name={t(status.nameKey)}
        description={t('modelChat.localModels.systemPurpose')}
        modelId={availability?.status === 'available' ? status.targetId : undefined}
      />
      {statusKey !== undefined && <Text className="text-sm">{t(statusKey)}</Text>}
      {reasonKey !== undefined && (
        <Text className="text-sm text-muted-foreground">{t(reasonKey)}</Text>
      )}
      {toolUse.kind === 'some' && (toolUse.tools.length > 0 || toolUse.option) && (
        <>
          <Text
            testID={`local-model-limitations-${status.provider}`}
            variant="caption"
            className="mt-1 border-t-[0.5px] border-hair-soft pt-3"
          >
            {t('modelChat.localModels.limitations')}
          </Text>
          {toolUse.tools.length > 0 && (
            <Text
              testID={`local-model-unusable-${status.provider}`}
              variant="caption"
              className="mt-1"
            >
              {t('modelChat.localModels.cannotUse', {
                items: toolUse.tools.map(toolDisplayName).join(t('common.listJoiner')),
              })}
            </Text>
          )}
          {toolUse.option && (
            <Text
              testID={`local-model-unusable-options-${status.provider}`}
              variant="caption"
              className="mt-1"
            >
              {t('modelChat.localModels.cannotUseOptions')}
            </Text>
          )}
        </>
      )}
      <ModelDownloadControl status={status} />
    </View>
  );
}

/**
 * The system providers this build registers, each with its availability, the
 * tools it cannot run and its download control.
 *
 * `statuses` is the seam a capture or a proof injects a status through: the real
 * store never reports an available Apple model on a machine without one, so the
 * row's own copy is measured on a device that refuses nothing. Without it the
 * registered providers answer.
 */
export function LocalModelSection({
  statuses,
  ...selection
}: Readonly<{ statuses?: readonly LocalModelStatus[] }> & ProviderSelection) {
  const { organizationId } = useOrganization();
  const offered = useOfferedTools(organizationId ?? undefined);
  const stored = useLocalModels(offered);
  const localModels = statuses ?? stored;
  if (localModels.length === 0) {
    return null;
  }
  return (
    <View className="gap-2">
      {localModels.map(status => (
        <LocalModelRow key={status.provider} status={status} {...selection} />
      ))}
    </View>
  );
}
