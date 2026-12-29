import { View } from 'react-native';
import { Terminal } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { SelectableText } from '@/components/ui/selectable-text';
import { codeFieldTextStyle } from '@/lib/rtl-text';

import { MonoScrollBlock } from '../mono-scroll-block';
import { normalizeTerminalOutput } from '../normalize-terminal-output';
import { toolInputFields } from '../tool-input-fields';
import { ToolCardRow } from './tool-card-row';
import { TOOL_VALUE_SURFACE_CLASS } from './value-surface';
import { ToolErrorText } from './tool-error-text';

/**
 * Sheet body for a bash tool part: the `$ command` block, the output block,
 * and the error. Renders only inside the detail sheet — attachments and the
 * pending/running status line live in `ToolPartDetailBody`.
 */
export function BashToolCardBody({ part }: Readonly<{ part: ToolPart }>) {
  const command = toolInputFields(part).command ?? '';
  const commandText = `$ ${command}`;

  const rawOutput = part.state.status === 'completed' ? part.state.output : undefined;
  const output = rawOutput === undefined ? undefined : normalizeTerminalOutput(rawOutput);
  const rawError = part.state.status === 'error' ? part.state.error : undefined;
  const error = rawError === undefined ? undefined : normalizeTerminalOutput(rawError);

  return (
    <View className="gap-2">
      {command.length > 0 ? (
        <View className={TOOL_VALUE_SURFACE_CLASS}>
          {/* A command is code that must copy verbatim: the code field's own
              style keeps it on the left in every interface (not on the label's
              start edge) and pins its direction, which also keeps the RTL base
              mark out of the copied text (see `rtlBaseMarkedChildren`). */}
          <SelectableText
            className="font-mono text-xs leading-[1rem] text-foreground"
            style={codeFieldTextStyle()}
          >
            {commandText}
          </SelectableText>
        </View>
      ) : null}
      {output ? <MonoScrollBlock content={output} textClassName="text-muted-foreground" /> : null}
      <ToolErrorText error={error} />
    </View>
  );
}

export function BashToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={Terminal} />;
}
