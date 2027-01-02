import { FileSearch } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { type ReactNode } from 'react';

import { type ResultRowsModel } from '../tool-list-model';
import { renderResultRowsToolCardBody } from './result-rows-tool-card-body';
import { ToolCardRow } from './tool-card-row';

/**
 * Sheet body for a grep tool part: one row per result path with the `Found N`
 * summary as a muted caption and `path:` file headers emphasized, plus the
 * error. Renders only inside the detail sheet — attachments and the
 * pending/running status line live in `ToolPartDetailBody`.
 */
export function GrepToolCardBody({
  part,
  resultModel,
  header,
}: Readonly<{ part: ToolPart; resultModel?: ResultRowsModel; header?: ReactNode }>) {
  return renderResultRowsToolCardBody({ part, kind: 'grep', resultModel, header });
}

export function GrepToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={FileSearch} />;
}
