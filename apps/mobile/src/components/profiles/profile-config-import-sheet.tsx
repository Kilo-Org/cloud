/* eslint-disable max-lines -- the import sheet keeps paste, async preview, apply, and dismiss-guard state in one sheet */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { toast } from 'sonner-native';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import {
  defaultImportSelection,
  hasImportableItems,
  type ImportCategoryView,
  importCategoryViews,
  type ImportIssueView,
  importIssueViews,
  type ImportSelection,
  importSelectionRequest,
  MAX_VISIBLE_FIELD_CHANGES,
  selectedImportCount,
  selectedOverwriteCount,
  selectedReactivatedLabels,
} from '@/components/profiles/config-import-preview-model';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { ClipboardPaste } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { configImportArchiveFromTextAsync } from '@/lib/config-import-archive';
import { hasUsableMessage } from '@/lib/usable-error-message';
import { useConfigImportMutations } from '@/lib/hooks/use-config-import-mutations';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

type ProfileConfigImportSheetProps = Readonly<{
  profileId: string;
  organizationId?: string;
  onClose: () => void;
}>;

/**
 * The mutation hooks report failures inline here: the sheet renders them above
 * its own content, so the reader sees the server's reason without leaving it.
 * A refusal without a readable message falls back to the sheet's own copy.
 */
function errorMessage(error: unknown): string | null {
  return hasUsableMessage(error) ? error.message : null;
}

function FieldChanges({
  changes,
}: Readonly<{ changes: ImportCategoryView['items'][number]['changes'] }>) {
  const visible = changes.slice(0, MAX_VISIBLE_FIELD_CHANGES);
  const overflow = changes.length - visible.length;
  return (
    <View className="mt-1 gap-1">
      {visible.map((change, index) => (
        <Text key={`${change.field}:${String(index)}`} variant="caption">
          {`${change.field}: ${change.before} → ${change.after}`}
        </Text>
      ))}
      {overflow > 0 ? <Text variant="caption">{`+${String(overflow)}`}</Text> : null}
    </View>
  );
}

/**
 * Paste a local Kilo config, review what the import would add or change, and
 * apply the sections kept. The server owns the parse and the diff, so an
 * invalid config comes back as its own issues and messages.
 *
 * The archive is built from the pasted text in the app
 * (`config-import-archive.ts`): the import procedures take a base64 ZIP, which
 * is also what the web uploader sends.
 */
export function ProfileConfigImportSheet({
  profileId,
  organizationId,
  onClose,
}: Readonly<ProfileConfigImportSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { confirm, dialog } = useConfirmDialog();
  const { previewConfigImport, applyConfigImport } = useConfigImportMutations(organizationId);
  const colors = useThemeColors();

  const textRef = useRef('');
  const archiveRef = useRef<string | null>(null);
  // Remount token for the pasted-config field, which is uncontrolled.
  const [pasteToken, setPasteToken] = useState(0);
  const [views, setViews] = useState<readonly ImportCategoryView[]>([]);
  const [selection, setSelection] = useState<ImportSelection>({
    agents: false,
    commands: false,
    skills: false,
    instructions: false,
  });
  const [issues, setIssues] = useState<readonly ImportIssueView[]>([]);
  const [hasPreview, setHasPreview] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // One admission store for both phases: a preview and an apply share the
  // single pending entry, so a second tap cannot start either while one runs.
  const { feedback, begin } = useSurfaceFeedback<never>();

  const busy = feedback.status === 'pending';
  const selectedCount = selectedImportCount(views, selection);
  const nothingToImport = hasPreview && !hasImportableItems(views);

  const {
    requestClose,
    requestDismiss,
    dialog: discardDialog,
  } = useSheetDismissGuard({
    isDirty: () => !hasPreview && textRef.current.trim().length > 0,
    onDiscard: onClose,
  });

  const pasteFromClipboard = async () => {
    try {
      // Loaded on tap, like the composer's copy actions: the sheet's own module
      // graph stays free of a native module it does not need until then.
      const { getStringAsync } = await import('expo-clipboard');
      const text = await getStringAsync();
      if (text.trim().length === 0) {
        return;
      }
      textRef.current = text;
      setPasteToken(token => token + 1);
      setFailure(null);
    } catch {
      setFailure(t('profiles.importConfigPasteFailed'));
    }
  };

  const runPreview = async () => {
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    setFailure(null);
    try {
      const built = await configImportArchiveFromTextAsync(textRef.current);
      if (!attempt.owns()) {
        return;
      }
      if (!built.ok) {
        setFailure(
          t(
            built.error === 'empty' ? 'profiles.importConfigEmpty' : 'profiles.importConfigTooLarge'
          )
        );
        return;
      }
      const result = await previewConfigImport.mutateAsync({
        profileId,
        archive: built.archive,
      });
      if (!attempt.owns()) {
        return;
      }
      const categoryViews = importCategoryViews(result);
      archiveRef.current = built.archive;
      setViews(categoryViews);
      setSelection(defaultImportSelection(categoryViews));
      setIssues(importIssueViews(result));
      setHasPreview(true);
    } catch (error) {
      if (attempt.owns()) {
        setFailure(errorMessage(error) ?? t('profiles.importConfigPreviewFailed'));
      }
    } finally {
      attempt.abandon();
    }
  };

  const applySelection = async () => {
    if (archiveRef.current === null || selectedCount === 0) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    setFailure(null);
    try {
      await applyConfigImport.mutateAsync({
        profileId,
        archive: archiveRef.current,
        selection: importSelectionRequest(views, selection),
      });
      if (!attempt.owns()) {
        return;
      }
      toast.success(t('profiles.importConfigApplied'));
      onClose();
    } catch (error) {
      if (attempt.owns()) {
        setFailure(errorMessage(error) ?? t('profiles.importConfigApplyFailed'));
      }
    } finally {
      attempt.abandon();
    }
  };

  const runApply = () => {
    if (archiveRef.current === null || selectedCount === 0) {
      return;
    }
    // Only a selected definition marked Changed replaces a cloud version, so
    // the confirmation follows the diff rather than the number of sections.
    if (selectedOverwriteCount(views, selection) === 0) {
      void applySelection();
      return;
    }
    const reactivatedLabels = selectedReactivatedLabels(views, selection);
    const overwriteMessage = t('profiles.importConfigOverwriteMessage');
    const reactivationWarning =
      reactivatedLabels.length === 0
        ? ''
        : `\n\n${reactivatedLabels
            .map(label => `${label}: ${t('common.disabled')} → ${t('common.enabled')}`)
            .join('\n')}`;
    confirm({
      title: t('profiles.importConfigOverwriteTitle'),
      message: `${overwriteMessage}${reactivationWarning}`,
      confirmLabel: t('profiles.importConfigApplyAction'),
      onConfirm: () => {
        void applySelection();
      },
    });
  };

  return (
    <SessionPageSheet visible onClose={onClose} onRequestDismiss={requestDismiss}>
      <SheetHeader
        title={t('profiles.importConfigTitle')}
        onDone={() => {
          if (hasPreview) {
            runApply();
            return;
          }
          void runPreview();
        }}
        onCancel={requestClose}
        doneLabel={
          hasPreview
            ? t('profiles.importConfigApplyAction')
            : t('profiles.importConfigPreviewAction')
        }
        doneDisabled={busy || (hasPreview && selectedCount === 0)}
        topInset="ios-page-sheet"
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
      >
        {failure === null ? null : (
          <AccessibleStatus message={failure} tone="error" className="text-sm" />
        )}

        <Text variant="muted">{t('profiles.importConfigHint')}</Text>
        <FormField
          key={`config-import-${pasteToken}`}
          label={t('profiles.importConfigLabel')}
          defaultValue={textRef.current}
          disabled={busy || hasPreview}
          multiline
          textAlignVertical="top"
          className="min-h-40 max-h-56 leading-[1.25rem] font-mono text-xs"
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={value => {
            textRef.current = value;
          }}
        />
        <Button
          variant="outline"
          onPress={() => {
            void pasteFromClipboard();
          }}
          disabled={busy || hasPreview}
        >
          <ClipboardPaste size={16} color={colors.foreground} />
          <Text>{t('profiles.importConfigPasteAction')}</Text>
        </Button>

        {hasPreview ? (
          <Button
            variant="ghost"
            disabled={busy}
            onPress={() => {
              archiveRef.current = null;
              setViews([]);
              setSelection({
                agents: false,
                commands: false,
                skills: false,
                instructions: false,
              });
              setIssues([]);
              setHasPreview(false);
              setFailure(null);
            }}
          >
            <Text>{t('profiles.importConfigStartOver')}</Text>
          </Button>
        ) : null}

        {nothingToImport ? (
          <Text variant="muted">{t('profiles.importConfigNothingToImport')}</Text>
        ) : null}

        {views.map(section => (
          <Section
            key={section.category}
            label={t(section.titleKey)}
            notice={renderRowTrailing({
              kind: 'switch',
              value: selection[section.category],
              accessibilityLabel: t('profiles.importConfigIncludeSection', {
                name: t(section.titleKey),
              }),
              disabled: busy,
              onValueChange: selected => {
                setSelection(current => ({ ...current, [section.category]: selected }));
              },
            })}
          >
            <RowGroup>
              {section.items.map(item => (
                <RowFrame
                  key={`${section.category}:${item.id}`}
                  title={item.label}
                  subtitle={
                    item.reactivates
                      ? {
                          text: `${t('common.disabled')} → ${t('common.enabled')}`,
                          className: 'text-warn',
                        }
                      : undefined
                  }
                  footer={
                    item.changes.length > 0 ? <FieldChanges changes={item.changes} /> : undefined
                  }
                  // A long skill or agent name truncates instead of pushing the
                  // status out of the row: the value holds its own width.
                  trailing={{
                    kind: 'value',
                    text: t(
                      item.status === 'added'
                        ? 'profiles.importConfigAdded'
                        : 'profiles.importConfigChanged'
                    ),
                    face: 'text',
                    shrink: false,
                  }}
                />
              ))}
            </RowGroup>
          </Section>
        ))}

        {issues.length === 0 ? null : (
          <Section label={t('profiles.importConfigIssuesTitle')}>
            <View className="gap-1">
              {issues.map((issue, index) => (
                <Text key={`${issue.severity}:${String(index)}`} variant="caption">
                  {`${issue.severity === 'error' ? '●' : '○'} ${issue.message}`}
                </Text>
              ))}
            </View>
          </Section>
        )}
        <View className="h-3" />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
      {discardDialog}
    </SessionPageSheet>
  );
}
