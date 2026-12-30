import { useMemo } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';

import { useTranscriptTextSelectable } from './bubble-text-selection-context';
import { ChatMarkdownText } from './chat-markdown-text';
import { prepareMonoScrollContent, READ_CODE_CHARACTER_CAP } from './mono-scroll-block-model';
import { balanceCodeFences, type MarkdownBody } from './read-tool-markdown';

export type PreparedReadMarkdown = {
  displayText: string;
  isTruncated: boolean;
  value: string;
};

/**
 * Capped display text and balanced fences for a markdown body. Fence balancing
 * runs on the capped display text so oversized reads never scan the full
 * pre-truncation file.
 */
export function prepareReadMarkdownBody(text: string): PreparedReadMarkdown {
  const { displayText, isTruncated } = prepareMonoScrollContent(text, READ_CODE_CHARACTER_CAP);
  return {
    displayText,
    isTruncated,
    value: balanceCodeFences(displayText),
  };
}

/**
 * Markdown body of a read or write tool part, rendered directly in the detail
 * sheet. The sheet scrolls, so the file renders here with no nested full-screen
 * reader, up to the budget the code cards share: parsing an unbounded document
 * holds the JS thread.
 */
export function ReadMarkdownBody({ body }: Readonly<{ body: MarkdownBody }>) {
  const textSelectable = useTranscriptTextSelectable();
  const { t } = useTranslation();
  // Re-renders that only change translation, selection, footer, or parent
  // props reuse the capped prefix and balanced fences for unchanged text.
  const { isTruncated, value } = useMemo(() => prepareReadMarkdownBody(body.text), [body.text]);

  if (body.text === '') {
    return (
      <Text className="text-xs text-muted-foreground">{t('agentChat.filePart.fileEmpty')}</Text>
    );
  }

  return (
    <View className="gap-1">
      <ChatMarkdownText value={value} selectable={textSelectable} />
      {isTruncated ? (
        <Text
          accessibilityLabel={t('common.contentTruncated')}
          className="text-xs text-muted-foreground"
        >
          {t('common.truncated')}
        </Text>
      ) : null}
      {body.footer ? <Text className="text-xs text-muted-foreground">{body.footer}</Text> : null}
    </View>
  );
}
