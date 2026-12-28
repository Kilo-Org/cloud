import { FolderOpen } from '@/components/ui/icons';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';

import { type ResultRowsModel } from '../tool-list-model';
import { renderResultRowsToolCardBody } from './result-rows-tool-card-body';
import { ToolCardRow } from './tool-card-row';

/**
 * Sheet body for a list tool part: one plain row per output line, plus the
 * error. Renders only inside the detail sheet — attachments and the
 * pending/running status line live in `ToolPartDetailBody`.
 */
export function ListToolCardBody({
  part,
  resultModel,
}: Readonly<{ part: ToolPart; resultModel?: ResultRowsModel }>) {
  return renderResultRowsToolCardBody({ part, kind: 'list', resultModel });
}

export function ListToolCard({ part }: Readonly<{ part: ToolPart }>) {
  return <ToolCardRow part={part} icon={FolderOpen} />;
}
