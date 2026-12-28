import { useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, type TextInstance, View } from 'react-native';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import * as Haptics from 'expo-haptics';
import { impactHaptic } from '@/lib/haptics';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';

import { displaySafeText } from '@kilocode/app-shared/display-text';
import { type PermissionResponse } from '@kilocode/cloud-agent-sdk';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import {
  applyBlockingCardAppearance,
  type BlockingCardSubmissionError,
  formatBlockingCardTitle,
  getBlockingCardPresentationForKind,
} from '@/components/agents/blocking-card-state';
import { permissionToolLabel } from '@/components/agents/permission-tool-label';
import { announceForA11y, requestA11yFocus } from '@/lib/a11y/announce';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useMutedDisabledInk, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

// `metadata` is an untyped transport payload. Decode the one field that is
// display copy instead of narrowing its raw `unknown` shape with a runtime
// check.
const commandSchema = z.string();

type PermissionCardProps = {
  permission: string;
  patterns: string[];
  metadata?: Record<string, unknown>;
  onRespond: (response: PermissionResponse) => void;
  isSubmitting?: boolean;
  /**
   * Identifier for the current blocking request. Drives the on-mount
   * announce + focus effect so a new permission re-announces even if the
   * component instance is reused by React.
   */
  requestId: string;
  /**
   * Optional failure state from a previous response submission. The card
   * derives the rest of the presentation (CTAs, error text) from this via
   * the shared blocking-card-state FSM.
   */
  submissionError?: BlockingCardSubmissionError | null;
  /**
   * Total number of pending blocking requests (questions + permissions).
   * The card title receives a position hint when more than one request waits.
   */
  pendingCount?: number;
  /**
   * Persistent scopes that an Always Allow response would store. Shown before
   * the user commits to a persistent rule so broad grants are visible.
   */
  always?: string[];
};

export function PermissionCard({
  permission,
  patterns,
  metadata,
  onRespond,
  isSubmitting = false,
  requestId,
  submissionError = null,
  pendingCount = 1,
  always = [],
}: Readonly<PermissionCardProps>) {
  const colors = useThemeColors();
  const mutedDisabledInk = useMutedDisabledInk();
  const { t } = useTranslation();
  const [activeResponse, setActiveResponse] = useState<PermissionResponse | null>(null);

  // Accessibility presentation is derived from the shared FSM so the
  // selection logic and CTA flags stay covered by pure-logic tests.
  const presentation = useMemo(
    () => getBlockingCardPresentationForKind({ kind: 'permission', submissionError }),
    [submissionError]
  );

  // The card root wraps interactive controls, so it must NOT be an
  // accessibility element. The focus target is a non-interactive leaf title
  // inside the header; this keeps every Deny/Allow option reachable by
  // VoiceOver while still landing focus on the card when it appears.
  const titleRef = useRef<TextInstance | null>(null);
  const presentationRef = useRef(presentation);
  presentationRef.current = presentation;
  useEffect(
    () =>
      applyBlockingCardAppearance(presentationRef.current, titleRef, {
        announce: announceForA11y,
        focus: requestA11yFocus,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only announce/focus on a new request
    [requestId]
  );

  const isSkillShell = metadata?.skillShell === true;
  const isSandboxEscalation =
    metadata?.sandboxEscalation === true || permission === 'sandbox_escalation';
  // Skill-shell batches and sandbox escalations accept only once/reject;
  // never offer Always Allow for them.
  const allowAlways = !isSkillShell && !isSandboxEscalation;

  function handleRespond(response: PermissionResponse) {
    if (response === 'always' && !allowAlways) {
      return;
    }
    impactHaptic(Haptics.ImpactFeedbackStyle.Light);
    setActiveResponse(response);
    onRespond(response);
  }

  // Localized tool name from the catalog — never re-cased in code.
  const permissionDisplay = permissionToolLabel(permission);

  const title = formatBlockingCardTitle(t('agentChat.permissionCard.title'), pendingCount);
  const isInert = presentation.state === 'non-retryable';

  // The retry CTA re-sends the decision that failed, so its label names that
  // decision from the catalog. A recorded persistent decision cannot be
  // re-sent when persistent approval is not offered, so drop it and let the
  // card fall back to the explicit Deny / Allow controls instead of showing a
  // retry CTA that cannot run.
  const recordedRetryResponse = presentation.retryPermissionResponse;
  const retryPermissionResponse =
    recordedRetryResponse === 'always' && !allowAlways ? null : recordedRetryResponse;
  const retryLabel = retryPermissionResponse ? retryLabelFor(retryPermissionResponse) : null;
  const hasRetryCta =
    presentation.hasRetryCta && retryPermissionResponse !== null && retryLabel !== null;
  const hasPrimaryCta = presentation.hasPrimaryCta || (presentation.hasRetryCta && !hasRetryCta);

  function retryLabelFor(response: PermissionResponse): string {
    if (response === 'reject') {
      return t('agentChat.permissionCard.retryDeny');
    }
    if (response === 'always') {
      return t('agentChat.permissionCard.retryAlwaysAllow');
    }
    return t('agentChat.permissionCard.retryAllowOnce');
  }

  // Only the command is display copy. Other metadata entries are control flags
  // or machine payloads and must not reach the card as raw key/value rows.
  const parsedCommand = commandSchema.safeParse(metadata?.command);
  // An empty or whitespace-only command names no text to show; treat it as
  // absent so the stored scope stays visible in the standalone block.
  const command =
    parsedCommand.success && parsedCommand.data.trim() !== '' ? parsedCommand.data : null;
  // The patterns name the scope a stored rule covers. With a command visible,
  // only the patterns that differ from the command after trimming and
  // collapsing whitespace need a scope caption, and the command stays visible.
  const normalized = (value: string) => value.replaceAll(/\s+/g, ' ').trim();
  const scopePatterns =
    command === null
      ? patterns
      : patterns.filter(pattern => normalized(pattern) !== normalized(command));

  return (
    <Card className="mx-4 my-2 shrink">
      <View className="gap-1">
        <Text ref={titleRef} accessible accessibilityLabel={title} variant="heading">
          {title}
        </Text>
        <Text variant="caption">{presentation.protocolExplanation}</Text>
      </View>

      {presentation.errorMessage ? (
        <Text variant="caption" className="text-destructive">
          {presentation.errorMessage}
        </Text>
      ) : null}

      <ScrollView className="max-h-96 shrink">
        <View className="gap-3">
          <Text className="text-sm text-foreground">
            {t('agentChat.permissionCard.allowQuestion', { permission: permissionDisplay })}
          </Text>

          {command === null && patterns.length > 0 ? (
            <View className="gap-1 rounded-lg bg-muted p-2">
              <Text className="text-xs font-medium text-muted-foreground">
                {t('agentChat.permissionCard.appliesTo')}
              </Text>
              {patterns.map((pattern, index) => (
                <Text key={index} className="text-xs text-muted-foreground">
                  {patterns.length > 1 ? '• ' : null}
                  {isolateLtrBidiText(displaySafeText(pattern))}
                </Text>
              ))}
            </View>
          ) : null}

          {command ? (
            <View className="gap-1 rounded-lg bg-muted p-2">
              <Text className="text-xs font-medium text-muted-foreground">
                {t('profiles.commandLabel')}
              </Text>
              <Text className="text-xs text-muted-foreground">
                {isolateLtrBidiText(displaySafeText(command))}
              </Text>
              {scopePatterns.map((pattern, index) => (
                <Text key={index} className="text-xs text-muted-foreground">
                  {t('agentChat.permissionCard.appliesTo')}{' '}
                  {isolateLtrBidiText(displaySafeText(pattern))}
                </Text>
              ))}
            </View>
          ) : null}

          {allowAlways && always.length > 0 ? (
            <View className="gap-1 rounded-lg bg-muted p-2">
              <Text className="text-xs font-medium text-muted-foreground">
                {t('agentChat.permissionCard.alwaysAllow')}
              </Text>
              {always.map((entry, index) => (
                <Text key={index} className="text-xs text-muted-foreground">
                  {isolateLtrBidiText(displaySafeText(entry))}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </ScrollView>

      {hasPrimaryCta || hasRetryCta ? (
        <View className="flex-row gap-2 border-t-[0.5px] border-hair-soft pt-3">
          {hasPrimaryCta ? (
            <>
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                onPress={() => {
                  handleRespond('reject');
                }}
                disabled={isSubmitting || isInert}
                accessibilityRole="button"
                accessibilityLabel={t('agentChat.permissionCard.denyPermission')}
              >
                {activeResponse === 'reject' && isSubmitting ? (
                  <ActivityIndicator size="small" color={colors.foreground} />
                ) : (
                  <Text className={cn('text-xs', activeResponse === 'reject' && 'font-medium')}>
                    {t('agentChat.permissionCard.deny')}
                  </Text>
                )}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                onPress={() => {
                  handleRespond('once');
                }}
                disabled={isSubmitting || isInert}
                accessibilityRole="button"
                accessibilityLabel={t('agentChat.permissionCard.allowOnceAccessibility')}
              >
                {activeResponse === 'once' && isSubmitting ? (
                  <ActivityIndicator size="small" color={colors.foreground} />
                ) : (
                  <Text className={cn('text-xs', activeResponse === 'once' && 'font-medium')}>
                    {t('agentChat.permissionCard.allowOnce')}
                  </Text>
                )}
              </Button>
              {allowAlways ? (
                <Button
                  size="sm"
                  className="flex-1"
                  onPress={() => {
                    handleRespond('always');
                  }}
                  disabled={isSubmitting || isInert}
                  accessibilityRole="button"
                  accessibilityLabel={t('agentChat.permissionCard.alwaysAllowAccessibility')}
                >
                  {activeResponse === 'always' && isSubmitting ? (
                    <ActivityIndicator size="small" color={mutedDisabledInk} />
                  ) : (
                    <Text className={cn('text-xs', activeResponse === 'always' && 'font-medium')}>
                      {t('agentChat.permissionCard.alwaysAllow')}
                    </Text>
                  )}
                </Button>
              ) : null}
            </>
          ) : null}
          {hasRetryCta ? (
            <Button
              size="sm"
              className={cn(STATE_ACTION_CLASS, 'flex-1')}
              onPress={() => {
                handleRespond(retryPermissionResponse);
              }}
              disabled={isSubmitting || isInert}
              accessibilityRole="button"
              accessibilityLabel={retryLabel}
            >
              {isSubmitting ? <ActivityIndicator size="small" color={mutedDisabledInk} /> : null}
              <Text className={cn('text-xs', isSubmitting && 'ml-2')}>
                {isSubmitting ? t('agentChat.permissionCard.retrying') : retryLabel}
              </Text>
            </Button>
          ) : null}
        </View>
      ) : null}
    </Card>
  );
}
