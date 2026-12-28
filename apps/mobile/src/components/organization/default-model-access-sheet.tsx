import { type ReactNode, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { RadioGroup } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  type DefaultModelAccessMode,
  type DefaultModelAccessPolicy,
  defaultModelAccessSummaryText,
  resolveDefaultModelAccessMode,
} from '@/lib/organization/default-model-access-policy';
import { cn } from '@/lib/utils';

const SKELETON_ROW_COUNT = 3;
const BASE_MODES = ['default', 'all', 'none'] as const satisfies readonly DefaultModelAccessMode[];

type DefaultModelAccessSheetProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  /** The saved default model-access policy, if the organization has one. */
  policy: DefaultModelAccessPolicy | undefined;
  isPending: boolean;
  isError: boolean;
  /** The failed read's error, classified for the error state. */
  error: unknown;
  isFetching: boolean;
  /** Owners and admins may change the policy; billing managers read it only. */
  canEdit: boolean;
  saving: boolean;
  onRetry: () => void;
  onSave: (mode: DefaultModelAccessMode) => void;
}>;

function assertModeHandled(value: never): never {
  throw new Error(`Unhandled default model access mode: ${String(value)}`);
}

/**
 * The organization's default model-access policy. Owners and admins choose
 * between the unset default, all organization-approved models, no model access,
 * or keeping an existing selected allow list; billing managers see the same
 * choices read-only.
 */
export function DefaultModelAccessSheet({
  visible,
  onClose,
  policy,
  isPending,
  isError,
  error,
  isFetching,
  canEdit,
  saving,
  onRetry,
  onSave,
}: Readonly<DefaultModelAccessSheetProps>) {
  const { t } = useTranslation();
  const [selectedMode, setSelectedMode] = useState<DefaultModelAccessMode>(() =>
    resolveDefaultModelAccessMode(policy)
  );

  useEffect(() => {
    if (visible) {
      setSelectedMode(resolveDefaultModelAccessMode(policy));
    }
  }, [visible, policy]);

  const errorView = isError ? selectOrgListErrorView(error) : null;
  const existingSelected = policy?.data.mode === 'selected';
  const baseModes: readonly {
    mode: DefaultModelAccessMode;
    label: string;
    description?: string;
  }[] = BASE_MODES.map(mode => {
    switch (mode) {
      case 'default': {
        return { mode, label: t('organization.groups.defaults.modeDefault') };
      }
      case 'all': {
        return { mode, label: t('organization.groups.defaults.modeAll') };
      }
      case 'none': {
        return { mode, label: t('organization.groups.defaults.modeNone') };
      }
      default: {
        return assertModeHandled(mode);
      }
    }
  });
  const modes = existingSelected
    ? [
        ...baseModes,
        {
          mode: 'selected' as const,
          label: t('organization.groups.defaults.modeSelected'),
          description: defaultModelAccessSummaryText(t, policy),
        },
      ]
    : baseModes;

  let body: ReactNode = null;
  if (isPending) {
    body = (
      <RowGroup>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} subtitle />
        ))}
      </RowGroup>
    );
  } else if (errorView !== null) {
    body = (
      <QueryError
        placement="top"
        compact
        variant={errorView.variant}
        title={t('organization.groups.defaults.loadError')}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isFetching}
      />
    );
  } else {
    body = (
      <View className="gap-3">
        {canEdit ? null : <Text variant="muted">{t('organization.groups.defaults.readOnly')}</Text>}
        <RadioGroup label={t('organization.groups.defaults.rowLabel')}>
          <RowGroup>
            {modes.map(mode => (
              <ChoiceRow
                key={mode.mode}
                label={mode.label}
                description={mode.description}
                selected={selectedMode === mode.mode}
                disabled={!canEdit || saving}
                testID={`default-model-access-mode-${mode.mode}`}
                onPress={() => {
                  setSelectedMode(mode.mode);
                }}
              />
            ))}
          </RowGroup>
        </RadioGroup>
      </View>
    );
  }

  const commitDisabled = !canEdit || saving || isPending || isError;
  // Save is offered only once there is a policy to commit: while loading or
  // after a failed read the header's close control is the only useful action,
  // and it stays high-contrast in dark mode instead of a dimmed disabled Save.
  const showSave = canEdit && !isPending && !isError;

  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={t('organization.groups.defaults.sheetTitle')}
        variant={showSave ? 'default' : 'close'}
        onDone={
          showSave
            ? () => {
                onSave(selectedMode);
              }
            : onClose
        }
        onCancel={showSave ? onClose : undefined}
        doneLabel={showSave ? t('common.save') : undefined}
        doneBusy={showSave && saving}
        doneDisabled={showSave && commitDisabled}
        topInset="never"
        underHandle
        surfaceClassName="bg-card border-t border-border"
      />
      <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>{body}</View>
    </Sheet>
  );
}
