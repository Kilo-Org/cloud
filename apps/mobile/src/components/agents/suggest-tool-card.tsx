import { atom, useAtomValue } from 'jotai';
import { View } from 'react-native';
import { Sparkles } from '@/components/ui/icons';
import { type StandaloneSuggestion, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';

import { Card } from '@/components/ui/card';
import { SelectableText } from '@/components/ui/selectable-text';

import { FixedPartRow } from './fixed-part-row';
import { MonoScrollBlock } from './mono-scroll-block';
import { useOpenPartDetail } from './open-part-detail-context';
import { useOptionalSessionManager } from './session-manager-context';
import { resolveSuggestionPresentation, suggestionToolInputSchema } from './suggestion-card-state';
import { toolPartHasDetails } from './tool-card-display';
import { toolStatusLabel } from './tool-status-label';
import { GenericToolCardBody } from './tool-cards/generic-tool-card';
import { ToolErrorText } from './tool-cards/tool-error-text';
import { useToolDisplay } from './use-tool-display';

// The session preview renders transcript rows without a live session, so it
// has no active suggestion to show.
const noActiveSuggestionAtom = atom<StandaloneSuggestion | null>(null);

function useActiveToolSuggestion(part: ToolPart) {
  const manager = useOptionalSessionManager();
  const activeSuggestion = useAtomValue(manager?.atoms.activeSuggestion ?? noActiveSuggestionAtom);
  const matches =
    resolveSuggestionPresentation(part.state.status, part.callID, activeSuggestion) ===
    'interactive';
  return matches ? activeSuggestion : null;
}

export function SuggestToolCard({ part }: Readonly<{ part: ToolPart }>) {
  const suggestion = useActiveToolSuggestion(part);
  const { t } = useTranslation();
  const openPartDetail = useOpenPartDetail();
  const display = useToolDisplay(part);
  const label = suggestion?.text ?? display.subtitle ?? display.title;
  const hasDetails = suggestion !== null || toolPartHasDetails(part);

  return (
    <FixedPartRow
      icon={Sparkles}
      label={label}
      translatable={suggestion !== null || display.translatable}
      status={part.state.status}
      accessibilityLabel={t('agentChat.toolCard.accessibility', {
        label,
        status: toolStatusLabel(t, part.state.status),
      })}
      onPress={
        hasDetails && openPartDetail
          ? () => {
              openPartDetail(part.id);
            }
          : undefined
      }
    />
  );
}

export function SuggestToolCardBody({ part }: Readonly<{ part: ToolPart }>) {
  const suggestion = useActiveToolSuggestion(part);
  const input = suggestionToolInputSchema.safeParse(part.state.input);
  const details =
    suggestion ??
    (input.success ? { text: input.data.suggest, actions: input.data.actions } : null);
  if (!details) {
    return <GenericToolCardBody part={part} />;
  }

  return (
    <View className="gap-3">
      <SelectableText className="text-sm text-foreground">{details.text}</SelectableText>
      {details.actions.map((action, index) => (
        <Card key={`${action.label}-${index}`}>
          <SelectableText className="text-sm font-medium text-foreground">
            {action.label}
          </SelectableText>
          {action.description ? (
            <SelectableText className="text-sm text-muted-foreground">
              {action.description}
            </SelectableText>
          ) : null}
          <MonoScrollBlock content={action.prompt} textClassName="text-foreground" />
        </Card>
      ))}
      {part.state.status === 'completed' && part.state.output ? (
        <MonoScrollBlock content={part.state.output} textClassName="text-foreground" />
      ) : null}
      <ToolErrorText error={part.state.status === 'error' ? part.state.error : undefined} />
    </View>
  );
}
