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

  if (body.text === '') {
    return (
      <Text className="text-xs text-muted-foreground">{t('agentChat.filePart.fileEmpty')}</Text>
    );
  }

  const { displayText, isTruncated } = prepareMonoScrollContent(body.text, READ_CODE_CHARACTER_CAP);

  return (
    <View className="gap-1">
      <ChatMarkdownText
        // A cut inside a fence would draw everything after it as code.
        value={isTruncated ? balanceCodeFences(displayText) : displayText}
        selectable={textSelectable}
      />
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
