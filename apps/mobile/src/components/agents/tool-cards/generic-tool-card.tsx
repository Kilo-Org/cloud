import { View } from 'react-native';
import { Plug } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { buildToolDetail } from '@kilocode/app-shared/tool-detail';
import { useTranslation } from 'react-i18next';

import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { codeFieldTextStyle } from '@/lib/rtl-text';

import { MonoScrollBlock } from '../mono-scroll-block';
import { normalizeTerminalOutput } from '../normalize-terminal-output';
import { getToolFileAttachments, getToolImageAttachments } from '../tool-card-attachments';
import { toolFieldLabel } from '../tool-field-label';
import { withToolPartInput } from '../tool-part-input';
import { ToolCardRow } from './tool-card-row';
import { TOOL_VALUE_SURFACE_CLASS } from './value-surface';
import { ToolErrorText } from './tool-error-text';

/**
 * Sheet body for a generic tool part (including unknown tools): one labelled
 * row per projected argument (or question) field, the formatted output, and the
 * error. A terminal part with none of those — an unknown tool that took no
 * arguments and returned nothing — still shows a muted `No output.` line, so the
 * sheet never opens as an empty region under its header. A failed part shows
 * its error line in place of that empty line, even when the message is blank,
 * so a failed call never reads as a successful empty result. Renders only inside
 * the detail sheet — attachments and the pending/running status line live in
 * `ToolPartDetailBody`.
 *
 * A row is labelled in the reader's language for a known tool argument, and with
 * the raw key for an MCP or plugin argument the app does not know.
 *
 * `inputMaxLength` caps each field value; it is set by the patch card's
 * fallback so a giant unparseable `patchText` cannot hang the sheet. Every
 * other caller leaves it undefined and gets the shared default cap.
 */
export function GenericToolCardBody({
  part,
  inputMaxLength,
}: Readonly<{ part: ToolPart; inputMaxLength?: number }>) {
  const { t } = useTranslation();
  const detail = buildToolDetail(withToolPartInput(part), { valueMaxLength: inputMaxLength });
  // Attachments render above this body in the dispatcher and are themselves
  // output, so their presence keeps the `No output.` line off. Pending and
  // running parts already carry the dispatcher's status line, so only a
  // terminal part with nothing else to show needs the empty state.
  const hasAttachments =
    getToolImageAttachments(part).length + getToolFileAttachments(part).length > 0;
  const normalizedOutput =
    detail.output === undefined ? undefined : normalizeTerminalOutput(detail.output.text);
  const outputText =
    normalizedOutput !== undefined && normalizedOutput.trim().length > 0
      ? normalizedOutput
      : undefined;
  // The status, not the message text, decides whether the part failed. A blank
  // error message therefore still shows a failure line (falling back to a plain
  // label) rather than the `No output.` line, which would read as a successful
  // empty result.
  const rawError = detail.status === 'error' ? detail.error : undefined;
  let errorText = rawError === undefined ? undefined : normalizeTerminalOutput(rawError);
  if (errorText?.trim().length === 0) {
    errorText = t('common.failed');
  }
  const showEmptyState =
    detail.fields.length === 0 &&
    outputText === undefined &&
    errorText === undefined &&
    !hasAttachments &&
    detail.status !== 'pending' &&
    detail.status !== 'running';

  return (
    <View className="gap-2">
      {detail.fields.map((field, index) => (
        <View key={`${field.key}-${index}`} className="gap-1">
          <Text className="text-xs text-muted-foreground">{toolFieldLabel(t, field.key)}</Text>
          <View className={TOOL_VALUE_SURFACE_CLASS}>
            {/* Tool arguments are code-like values (commands, paths, script
                names); like the output block below, they stay on the left in
                every interface rather than following a right-aligned label. */}
            <SelectableText
              className="font-mono text-xs text-foreground"
              style={codeFieldTextStyle()}
            >
              {field.value}
            </SelectableText>
          </View>
        </View>
      ))}
      {outputText !== undefined ? (
        <MonoScrollBlock content={outputText} textClassName="text-foreground" />
      ) : null}
      <ToolErrorText error={errorText} />
      {showEmptyState ? (
        <SelectableText className="text-sm text-muted-foreground">
          {t('agentChat.toolCard.noOutput')}
        </SelectableText>
      ) : null}
    </View>
  );
}

export function GenericToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={Plug} />;
}
