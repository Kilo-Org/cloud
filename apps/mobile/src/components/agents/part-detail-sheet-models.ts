import { type Part } from '@kilocode/cloud-agent-sdk';
import { isApplyPatchToolName } from '@kilocode/session-ingest-contracts';
import { useMemo } from 'react';

import { isToolPart } from './part-types';
import { resolveReadFileDisplay } from './read-tool-markdown';
import { buildResultRowsModel, buildTodoListModel, type ResultRowsKind } from './tool-list-model';
import { toolInputFields } from './tool-input-fields';
import { toolPartInput } from './tool-part-input';
import { buildToolPatchModel } from './tool-patch-model';

/**
 * Memoizes the projection models shared between the centering decision and the
 * detail body so unrelated rerenders do not rebuild them.
 */
export function usePartDetailSheetModels(part: Part) {
  const toolPart = isToolPart(part) ? part : null;
  let resultKind: ResultRowsKind | null = null;
  if (
    toolPart &&
    (toolPart.tool === 'glob' || toolPart.tool === 'grep' || toolPart.tool === 'list')
  ) {
    resultKind = toolPart.tool;
  }
  const resultOutput = toolPart?.state.status === 'completed' ? toolPart.state.output : undefined;
  const resultModel = useMemo(
    () => (resultKind && resultOutput ? buildResultRowsModel(resultOutput, resultKind) : undefined),
    [resultKind, resultOutput]
  );
  const isReadTool = toolPart?.tool === 'read';
  const readStatus = toolPart?.state.status;
  const readOutput = toolPart?.state.status === 'completed' ? toolPart.state.output : undefined;
  const readMetadata = toolPart?.state.status === 'completed' ? toolPart.state.metadata : undefined;
  const readMetadataDisplay = readMetadata?.display;
  const readDisplay = useMemo(
    () => {
      if (toolPart?.tool !== 'read') {
        return undefined;
      }
      return resolveReadFileDisplay(toolPart) ?? null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resolveReadFileDisplay reads only completed status, display metadata and output tracked here
    [isReadTool, readStatus, readMetadataDisplay, readOutput]
  );
  const isTodoTool = toolPart?.tool === 'todoread' || toolPart?.tool === 'todowrite';
  const todoStatus = toolPart?.state.status;
  const todoMetadata =
    toolPart && toolPart.state.status !== 'pending' ? toolPart.state.metadata : undefined;
  const todoMetadataTodos = todoMetadata?.todos;
  const todoInputTodos = toolPart ? toolPartInput(toolPart).todos : undefined;
  const todoOutput = toolPart?.state.status === 'completed' ? toolPart.state.output : undefined;
  const todoModel = useMemo(
    () => {
      if (toolPart?.tool !== 'todoread' && toolPart?.tool !== 'todowrite') {
        return undefined;
      }
      return buildTodoListModel(toolPart);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildTodoListModel reads only status, metadata todos, input todos and completed output tracked here
    [isTodoTool, todoStatus, todoMetadataTodos, todoInputTodos, todoOutput]
  );
  const patchTool = toolPart?.tool;
  const isPatchTool = isApplyPatchToolName(patchTool);
  const patchInput = toolPart?.state.input;
  const patchText = useMemo(
    () => {
      if (!isPatchTool || !toolPart) {
        return '';
      }
      return toolInputFields(toolPart).patchText ?? '';
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toolInputFields reads only the part input tracked here
    [isPatchTool, patchInput]
  );
  const patchModel = useMemo(
    () => (toolPart ? buildToolPatchModel(toolPart, patchText) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildToolPatchModel reads only the tool and patch text tracked here
    [patchTool, patchText]
  );
  return { toolPart, resultModel, readDisplay, todoModel, patchModel };
}
