import { useMemo } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';

import { useTranscriptTextSelectable } from './bubble-text-selection-context';
import { ChatMarkdownText } from './chat-markdown-text';
import { prepareMonoScrollContent, READ_CODE_CHARACTER_CAP } from './mono-scroll-block-model';
import { balanceCodeFences, type MarkdownBody } from './read-tool-markdown';

/**
 * Markdown body of a read or write tool part, rendered directly in the detail
 * sheet. The sheet scrolls, so the file renders here with no nested full-screen
 * reader, up to the budget the code cards share: parsing an unbounded document
 * holds the JS thread.
 */
export function ReadMarkdownBody({ body }: Readonly<{ body: MarkdownBody }>) {
  const textSelectable = useTranscriptTextSelectable();
  const { t } = useTranslation();

  const rendered = useMemo(() => {
    if (body.text === '') {
      return undefined;
    }
    const { displayText, isTruncated } = prepareMonoScrollContent(
      body.text,
      READ_CODE_CHARACTER_CAP
    );
    const shouldBalance = body.balanceFences === true || isTruncated;
    return {
      // Balance only the capped visible text: a cut inside a fence would draw
      // everything after it as code, and balancing the unbounded document first
      // both rescans it and can count fences past the display budget.
      value: shouldBalance ? balanceCodeFences(displayText) : displayText,
      isTruncated,
    };
  }, [body.text, body.balanceFences]);

  if (body.text === '' || !rendered) {
    return (
      <Text className="text-xs text-muted-foreground">{t('agentChat.filePart.fileEmpty')}</Text>
    );
  }

  const { value, isTruncated } = rendered;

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
