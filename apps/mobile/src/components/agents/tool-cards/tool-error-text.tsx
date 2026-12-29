import { i18n } from '@/i18n';
import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { normalizeTerminalOutput } from '@/lib/normalize-terminal-output';

import {
  DEFAULT_MONO_SCROLL_MAX_LENGTH,
  prepareMonoScrollContent,
} from '../mono-scroll-block-model';

/**
 * The failure line of a tool card. The text comes from the tool and has no size
 * limit of its own, so it gets the display budget every tool output has.
 */
export function ToolErrorText({ error }: Readonly<{ error: string | undefined }>) {
  if (error === undefined) {
    return null;
  }
  const normalizedError = normalizeTerminalOutput(error);
  const failureText =
    normalizedError.trim().length === 0 ? i18n.t('common.failed') : normalizedError;
  const { displayText, isTruncated } = prepareMonoScrollContent(
    failureText,
    DEFAULT_MONO_SCROLL_MAX_LENGTH
  );
  return (
    <>
      <SelectableText className="text-xs text-destructive">{displayText}</SelectableText>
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
