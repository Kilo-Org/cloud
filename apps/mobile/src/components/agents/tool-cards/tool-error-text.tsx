import { i18n } from '@/i18n';
import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { withRtlInputAlignment } from '@/lib/rtl-text';

import { useTranscriptTextSelectable } from '../bubble-text-selection-context';
import {
  DEFAULT_MONO_SCROLL_MAX_LENGTH,
  prepareMonoScrollContent,
} from '../mono-scroll-block-model';

/**
 * The failure line of a tool card. The text comes from the tool and has no size
 * limit of its own, so it gets the display budget every tool output has.
 */
export function ToolErrorText({ error }: Readonly<{ error: string | undefined }>) {
  const textSelectable = useTranscriptTextSelectable();
  if (!error) {
    return null;
  }
  const { displayText, isTruncated } = prepareMonoScrollContent(
    error,
    DEFAULT_MONO_SCROLL_MAX_LENGTH
  );
  return (
    <>
      {textSelectable ? (
        <SelectableText
          className="text-xs text-red-700 dark:text-red-300"
          style={withRtlInputAlignment(undefined)}
        >
          {displayText}
        </SelectableText>
      ) : (
        <Text
          className="text-xs text-red-700 dark:text-red-300"
          style={withRtlInputAlignment(undefined)}
        >
          {displayText}
        </Text>
      )}
      {isTruncated ? (
        <Text
          accessibilityLabel={i18n.t('common.contentTruncated')}
          className="text-xs text-muted-foreground"
        >
          {i18n.t('common.truncated')}
        </Text>
      ) : null}
    </>
  );
}
