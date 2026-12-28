import type { LucideIcon } from 'lucide-react';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import type { ToolPart } from './types';
import { ToolCardShell } from './ToolCardShell';
import { ToolCodeBlock, ToolMarkdown } from './ToolOutput';
import { getDirectoryName } from './toolCardUtils';

type SearchToolCardProps = {
  toolPart: ToolPart;
  icon: LucideIcon;
  title: string;
  subtitleArgs: string[];
  runningLabel: string;
};

export function SearchToolCard({
  toolPart,
  icon,
  title,
  subtitleArgs,
  runningLabel,
}: SearchToolCardProps) {
  const { state } = toolPart;
  const path = typeof state.input.path === 'string' ? cloudAgentFileLabel(state.input.path) : '';
  const subtitle = [getDirectoryName(path), ...subtitleArgs].filter(Boolean).join(' ');
  const output = state.status === 'completed' ? state.output : undefined;

  return (
    <ToolCardShell
      icon={icon}
      title={title}
      subtitle={<span title={path}>{subtitle}</span>}
      status={state.status}
    >
      {path && <div className="text-muted-foreground font-mono text-xs break-all">{path}</div>}
      {output?.trim() && <ToolMarkdown content={output} />}
      {state.status === 'completed' && !output?.trim() && (
        <div className="text-muted-foreground text-xs italic">No matches found</div>
      )}
      {state.status === 'error' && (
        <ToolCodeBlock content={state.error} label="Error" className="text-destructive" />
      )}
      {state.status === 'running' && (
        <div className="text-muted-foreground text-xs italic">{runningLabel}</div>
      )}
      {state.status === 'pending' && (
        <div className="text-muted-foreground text-xs italic">Waiting to search...</div>
      )}
    </ToolCardShell>
  );
}
