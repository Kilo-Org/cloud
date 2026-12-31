import { Search } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { type ReactNode } from 'react';

import { type ResultRowsModel } from '../tool-list-model';
import { renderResultRowsToolCardBody } from './result-rows-tool-card-body';
import { ToolCardRow } from './tool-card-row';

/**
 * Sheet body for a glob tool part: one row per matched path with the `Found N`
 * summary as a muted caption (the `---` separator and truncation marker fold
 * into the model), plus the error. Renders only inside the detail sheet —
 * attachments and the pending/running status line live in `ToolPartDetailBody`.
 */
export function GlobToolCardBody({
  part,
  resultModel,
  header,
}: Readonly<{ part: ToolPart; resultModel?: ResultRowsModel; header?: ReactNode }>) {
  return renderResultRowsToolCardBody({ part, kind: 'glob', resultModel, header });
}

export function GlobToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={Search} />;
}
