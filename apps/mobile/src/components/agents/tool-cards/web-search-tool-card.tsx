import { View } from 'react-native';
import { Globe } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { MonoScrollBlock } from '../mono-scroll-block';
import { ToolCardRow } from './tool-card-row';
import { ToolErrorText } from './tool-error-text';

/**
 * Sheet body for a websearch/codesearch/webfetch tool part: the output block
 * and the error. The query/url lives in the sheet title. Renders only inside
 * the detail sheet — attachments and the pending/running status line live in
 * `ToolPartDetailBody`.
 */
export function WebSearchToolCardBody({ part }: Readonly<{ part: ToolPart }>) {
  const output = part.state.status === 'completed' ? part.state.output : undefined;
  const error = part.state.status === 'error' ? part.state.error : undefined;

  return (
    <View className="gap-2">
      {output ? <MonoScrollBlock content={output} textClassName="text-foreground" /> : null}
      <ToolErrorText error={error} />
    </View>
  );
}

export function WebSearchToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={Globe} />;
}
