import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { issueMessage } from '@/components/organization/guardrails-copy';
import { InputGuardrailsSection } from '@/components/organization/guardrails-input-section';
import { useMetadataLeaveGuard } from '@/components/profiles/use-metadata-leave-guard';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useSaveOrgGuardrails } from '@/lib/hooks/use-org-settings-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { configKey, draftsEqual } from '@/lib/organization/guardrails-config-key';
import {
  buildUpdateInput,
  type GuardrailsDraft,
  isGuardrailsFormDraft,
  type OrgGuardrails,
  type OrgGuardrailsConfig,
  toDraft,
} from '@/lib/organization/guardrails-draft';
import { guardrailsIssues } from '@/lib/organization/guardrails-issues';
import { type SettingsSaveFailure, settingsSaveStatus } from '@/lib/organization/settings-save';
import { orgGuardrailsFormDraftKey } from '@/lib/persist/drafts';
import { useFormDraft } from '@/lib/persist/use-form-draft';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { readTrpcErrorField } from '@/lib/trpc-error';

/**
 * The guardrails form: the dirty draft, its save, and the keep-editing gate.
 *
 * The web page autosaves; the phone saves on request, so a flaky connection
 * cannot half-apply a configuration. The keep-editing gate derives its phase
 * from the live draft comparison on every render; Back while the draft holds
 * edits asks Keep editing / Discard, and a settled save (or Cancel) disarms it.
 *
 * The draft also lives in the account-scoped encrypted store: a device language
 * change that flips the text direction reloads the bundle, which kills this tree
 * without running its cleanup, and the typed configuration would come back
 * empty. The form has the server's configuration to show, so it renders from
 * that at once and applies a restored draft once, only while the person has
 * typed nothing.
 */
export function GuardrailsForm({
  organizationId,
  canManageBilling = false,
  data,
  onReload,
}: Readonly<{
  organizationId: string;
  /** Whether the reader may change the plan; it picks the refusal's sentence. */
  canManageBilling?: boolean;
  data: OrgGuardrails;
  onReload?: () => Promise<OrgGuardrails | undefined>;
}>) {
  const { t } = useTranslation();
  // The screen resolves the reader's role once and hands it down: this form
  // renders no billing step beside the failure line, so a money role reads the
  // sentence that names the destination instead of one that claims an owner
  // must act.
  const save = useSaveOrgGuardrails(organizationId, canManageBilling);
  const { feedback, begin, clearWhere } = useSurfaceFeedback<SettingsSaveFailure>();
  const { groups } = data;
  const config = useMemo<OrgGuardrailsConfig>(
    () => ({
      enabled: data.enabled,
      group_id: data.group_id,
      detectors: data.detectors,
    }),
    [data.enabled, data.group_id, data.detectors]
  );
  const serverKey = useMemo(() => configKey(config), [config]);
  const serverVersion = data.version;
  const [syncedKey, setSyncedKey] = useState(serverKey);
  const [syncedVersion, setSyncedVersion] = useState(serverVersion);
  const lastServerRef = useRef({ key: serverKey, version: serverVersion });
  const [baseline, setBaseline] = useState(() => toDraft(config, serverVersion));
  const [draft, setDraft] = useState(() => toDraft(config, serverVersion));
  const [hasConflict, setHasConflict] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const dirty = useMemo(() => !draftsEqual(draft, baseline), [draft, baseline]);
  // An edit has to build on the latest draft, including one a refetch rebased,
  // rather than the one its render closed over, so both writers keep this ref in
  // step with the state they set.
  const draftRef = useRef(draft);
  // The section is remounted whenever the whole draft is replaced (a rebase, a
  // save's answer, Cancel), so no local state outlives the draft it described.
  const [draftGeneration, setDraftGeneration] = useState(0);
  const replaceDraft = (next: GuardrailsDraft) => {
    draftRef.current = next;
    setDraft(next);
    setDraftGeneration(generation => generation + 1);
  };

  const { userId, isLoading: isIdentityLoading } = useCurrentUserId();
  const formDraft = useFormDraft<GuardrailsDraft>({
    userId,
    isIdentityLoading,
    entityKey: orgGuardrailsFormDraftKey(organizationId),
    validate: isGuardrailsFormDraft,
  });
  // An edit owns the form: a stored draft that lands later never replaces typed
  // fields, and a restore runs once per mount.
  const touchedRef = useRef(false);
  const restoredRef = useRef(false);
  const restoredDraft = formDraft.kind === 'ready' ? formDraft.value : null;

  // A save already in flight owns the route: a Back press is dropped instead of
  // offered a Discard, because the write lands even if the screen popped first.
  const saving = feedback.status === 'pending';

  // Declared before the rebase block below, which reports on every render that
  // takes it.
  const guard = useMetadataLeaveGuard({
    enabled: true,
    isDirty: () => dirty,
    saving,
    // A confirmed Discard is the person dropping the draft on purpose, whether
    // or not the store has answered: `clear` writes through while loading.
    onDiscard: formDraft.clear,
  });

  // The restore writes through `replaceDraft`, which is rebuilt every render
  // now that it also keeps `draftRef` in step; `restoredRef` already makes this
  // effect run at most once, so it needs no dependency slot of its own.
  useEffect(() => {
    if (restoredDraft === null || touchedRef.current || restoredRef.current) {
      return;
    }
    restoredRef.current = true;
    // A draft stored by a build before versions existed has no trustworthy
    // base version, so it stays stale until the person reloads the server copy.
    replaceDraft(restoredDraft);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [restoredDraft]);

  // A refetch that moved the server's configuration rebases the form, unless
  // the form holds edits of its own or a save is in flight: those win, and the
  // next save sends their original base version, so the server refuses to
  // replace the newer settings. A rebased clean draft becomes `next`; a draft
  // that keeps its edits stays dirty and stale against the newer version until
  // the person reloads. While a save is in flight its settled result adopts the
  // baseline it produced, so a stray refetch cannot make the draft stale mid-save.
  const serverChanged =
    lastServerRef.current.key !== serverKey || lastServerRef.current.version !== serverVersion;
  if (!saving && serverChanged) {
    lastServerRef.current = { key: serverKey, version: serverVersion };
    if (serverKey !== syncedKey || serverVersion !== syncedVersion) {
      setSyncedKey(serverKey);
      setSyncedVersion(serverVersion);
      const next = toDraft(config, serverVersion);
      const clean = !dirty;
      setBaseline(next);
      if (clean) {
        replaceDraft(next);
      }
    }
  }

  const issues = guardrailsIssues(draft);
  const firstIssue = issues[0];
  const isStale = hasConflict || draft.version !== baseline.version;
  const editRevisionRef = useRef(0);
  const editDraft = (update: (current: GuardrailsDraft) => GuardrailsDraft) => {
    clearWhere(() => true);
    const next = update(draftRef.current);
    draftRef.current = next;
    editRevisionRef.current += 1;
    // An edit owns the form: a stored draft that lands later must not replace
    // the fields the person has already typed into.
    touchedRef.current = true;
    setDraft(next);
    // The whole draft, on every edit: a reload may follow any of them, and the
    // hook writes through while it still reports `loading`.
    formDraft.save(next);
  };

  const saveAttemptRef = useRef(0);
  const onSave = async () => {
    if (isStale || saving || isReloading) {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    const attemptId = saveAttemptRef.current + 1;
    saveAttemptRef.current = attemptId;
    try {
      const result = await save.mutateAsync({
        organizationId,
        ...buildUpdateInput(draft),
      });
      if (!attempt.owns() || attemptId !== saveAttemptRef.current) {
        return;
      }
      const saved: OrgGuardrailsConfig = {
        enabled: result.enabled,
        group_id: result.group_id,
        detectors: result.detectors,
      };
      const savedDraft = toDraft(saved, result.version);
      setSyncedKey(configKey(saved));
      setSyncedVersion(result.version);
      setBaseline(savedDraft);
      replaceDraft(savedDraft);
      setHasConflict(false);
      // The draft became the saved record; nothing is left to restore.
      restoredRef.current = true;
      formDraft.clear();
      attempt.succeed();
    } catch (error) {
      if (!attempt.owns() || attemptId !== saveAttemptRef.current) {
        return;
      }
      const conflict = readTrpcErrorField(error, 'code') === 'CONFLICT';
      if (conflict) {
        setHasConflict(true);
      }
      const failureMessage =
        knownServerErrorMessage(error, canManageBilling, 'absent') ??
        t('organizationGuardrails.statusFailed');
      attempt.fail({
        kind: 'save-failed',
        message: conflict ? t('prReview.mutationError.conflict') : failureMessage,
      });
      if (conflict && onReload) {
        try {
          await onReload();
        } catch {
          // The conflict stays on screen so the person can retry the reload.
        }
      }
    }
  };

  const reloadLatest = async () => {
    if (isReloading || saving) {
      return;
    }
    const attemptId = saveAttemptRef.current + 1;
    saveAttemptRef.current = attemptId;
    const editRevision = editRevisionRef.current;
    setIsReloading(true);
    try {
      const latest = onReload ? await onReload() : data;
      if (
        !latest ||
        attemptId !== saveAttemptRef.current ||
        editRevision !== editRevisionRef.current
      ) {
        return;
      }
      const latestConfig: OrgGuardrailsConfig = {
        enabled: latest.enabled,
        group_id: latest.group_id,
        detectors: latest.detectors,
      };
      const next = toDraft(latestConfig, latest.version);
      setSyncedKey(configKey(latestConfig));
      setSyncedVersion(latest.version);
      setBaseline(next);
      replaceDraft(next);
      setHasConflict(false);
      clearWhere(() => true);
      touchedRef.current = false;
      restoredRef.current = true;
      formDraft.clear();
    } catch {
      // The stale form stays as it was so the person can retry the reload.
    } finally {
      setIsReloading(false);
    }
  };

  const statusMessage = isStale
    ? t('prReview.mutationError.conflict')
    : settingsSaveStatus({
        t,
        feedback,
        draftIsDirty: dirty,
        blockingIssue: firstIssue === undefined ? null : issueMessage(t, firstIssue),
      });

  return (
    <View className="gap-6">
      {data.invalid_saved_detectors ? (
        <Card className="gap-1 border border-destructive">
          <Text className="text-sm font-medium text-foreground">
            {t('organizationGuardrails.invalidSavedTitle')}
          </Text>
          <Text variant="caption">{t('organizationGuardrails.invalidSavedBody')}</Text>
        </Card>
      ) : null}

      <InputGuardrailsSection
        key={`input-${draftGeneration}`}
        draft={draft}
        groups={groups}
        disabled={saving || isReloading}
        onChange={editDraft}
      />

      <View className="gap-2">
        {/* The slot keeps its height whether or not a message shows, so the
            buttons below never move when a save settles. */}
        <View className="min-h-5 justify-center">
          <AccessibleStatus
            message={statusMessage}
            tone={isStale || feedback.status === 'failed' ? 'error' : 'status'}
            className="text-sm"
          />
        </View>
        {isStale ? (
          <Button
            variant="outline"
            disabled={isReloading || saving}
            loading={isReloading}
            onPress={() => void reloadLatest()}
          >
            <Text>{t('common.refresh')}</Text>
          </Button>
        ) : null}
        <View className="flex-row gap-3">
          <Button
            variant="outline"
            className="flex-1"
            disabled={!dirty || saving}
            onPress={() => {
              clearWhere(() => true);
              setHasConflict(false);
              // Cancel drops the draft on purpose, so the stored copy goes too.
              touchedRef.current = true;
              formDraft.clear();
              replaceDraft(baseline);
            }}
          >
            <Text>{t('common.cancel')}</Text>
          </Button>
          <Button
            className="flex-1"
            loading={saving}
            disabled={!dirty || saving || issues.length > 0 || isStale}
            onPress={() => void onSave()}
          >
            <Text>{t('common.save')}</Text>
          </Button>
        </View>
      </View>
      {guard.dialog}
    </View>
  );
}
