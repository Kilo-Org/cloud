import { type Part } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { I18nManager, type TextStyle, View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { isolateBidiText } from '@/lib/bidi';
import { graphemePrefixWithin } from '@/lib/graphemes';
import { ltrValueTextStyle } from '@/lib/rtl-text';

const MAX_PROMPT_PREVIEW = 100;

type SubtaskPart = Extract<Part, { type: 'subtask' }>;

function promptPreview(prompt: string): string {
  return prompt.length > MAX_PROMPT_PREVIEW
    ? `${graphemePrefixWithin(prompt, MAX_PROMPT_PREVIEW)}...`
    : prompt;
}

/** Keeps server-authored copy on the interface's start edge without changing its own direction. */
const RTL_CONTENT_ALIGNMENT: TextStyle = { textAlign: 'right' };

/** Transcript card for a delegated subtask, whose details the preview shows. */
export function SubtaskPartRenderer({ part }: { part: SubtaskPart }) {
  const { t } = useTranslation();
  const contentAlignment = I18nManager.isRTL ? RTL_CONTENT_ALIGNMENT : undefined;
  return (
    <Card padding="none">
      <View className="gap-2 p-4">
        <View className="flex-row items-center gap-2">
          <View className="shrink-0 rounded-full border border-border bg-hair-soft px-2 py-0.5">
            <Text variant="caption" className="text-primary">
              {t('agentChat.partRenderer.subtask')}
            </Text>
          </View>
          <Text
            className="min-w-0 flex-1 text-sm font-medium"
            numberOfLines={1}
            style={ltrValueTextStyle()}
          >
            {part.agent}
          </Text>
        </View>
        {part.description ? (
          <Text variant="muted" direction="auto" style={contentAlignment}>
            {part.description}
          </Text>
        ) : null}
        {part.prompt ? (
          <View className="border-t-[0.5px] border-hair-soft pt-2">
            <Text variant="caption" direction="auto">
              {t('agentChat.partRenderer.subtaskPrompt', {
                prompt: isolateBidiText(promptPreview(part.prompt)),
              })}
            </Text>
          </View>
        ) : null}
      </View>
    </Card>
  );
}
