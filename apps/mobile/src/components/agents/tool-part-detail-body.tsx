import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { type ReactNode, useMemo } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';

import { SuggestToolCardBody } from './suggest-tool-card';
import { ToolErrorText } from './tool-cards/tool-error-text';
import { getToolFileAttachments, getToolImageAttachments } from './tool-card-attachments';
import { ToolCardFileAttachments } from './tool-card-file-attachments';
import { ToolCardImageAttachments } from './tool-card-image-attachments';
import {
  BashToolCardBody,
  EditToolCardBody,
  GenericToolCardBody,
  GlobToolCardBody,
  GrepToolCardBody,
  ListToolCardBody,
  PatchToolCardBody,
  ReadToolCardBody,
  TaskToolCardBody,
  TodoToolCardBody,
  WebSearchToolCardBody,
  WriteToolCardBody,
} from './tool-cards';
import { type ReadFileDisplay } from './read-tool-markdown';
import { type ResultRowsModel, type TodoListModel } from './tool-list-model';
import { buildToolPatchModel, type ToolPatchModel } from './tool-patch-model';
import { ToolPatchPreview } from './tool-patch-preview';
import { resolveToolPresentationKind } from './tool-presentation';

function renderToolBody(
  part: ToolPart,
  {
    resultModel,
    readDisplay,
    todoModel,
    resultHeader,
  }: {
    resultModel?: ResultRowsModel;
    readDisplay?: ReadFileDisplay | null;
    todoModel?: TodoListModel | null;
    resultHeader?: ReactNode;
  }
): ReactNode {
  const kind = resolveToolPresentationKind(part.tool);
  switch (kind) {
    case 'read': {
      return <ReadToolCardBody part={part} readDisplay={readDisplay} />;
    }
    case 'edit': {
      return <EditToolCardBody part={part} />;
    }
    case 'write': {
      return <WriteToolCardBody part={part} />;
    }
    case 'bash': {
      return <BashToolCardBody part={part} />;
    }
    case 'glob': {
      return <GlobToolCardBody part={part} resultModel={resultModel} header={resultHeader} />;
    }
    case 'grep': {
      return <GrepToolCardBody part={part} resultModel={resultModel} header={resultHeader} />;
    }
    case 'websearch': {
      return <WebSearchToolCardBody part={part} />;
    }
    case 'list': {
      return <ListToolCardBody part={part} resultModel={resultModel} header={resultHeader} />;
    }
    case 'patch': {
      return <PatchToolCardBody part={part} />;
    }
    case 'todo': {
      return <TodoToolCardBody part={part} todoModel={todoModel} />;
    }
    case 'task': {
      return <TaskToolCardBody part={part} />;
    }
    case 'suggest': {
      return <SuggestToolCardBody part={part} />;
    }
    case 'generic': {
      return <GenericToolCardBody part={part} />;
    }
    default: {
      const exhaustive: never = kind;
      void exhaustive;
      return <GenericToolCardBody part={part} />;
    }
  }
}

export function ToolPartDetailBody({
  part,
  resultModel,
  readDisplay,
  todoModel,
  imageFailed,
  onImageError,
  previewNotice,
  patchModel,
}: Readonly<{
  part: ToolPart;
  resultModel?: ResultRowsModel;
  readDisplay?: ReadFileDisplay | null;
  todoModel?: TodoListModel | null;
  imageFailed?: boolean;
  onImageError?: (uri: string) => void;
  /** Sheet-level notice rendered above the patch list header. */
  previewNotice?: ReactNode;
  /** Pre-parsed patch model supplied by the sheet to avoid parsing twice. */
  patchModel?: ToolPatchModel | null;
}>) {
  const { t } = useTranslation();
  const status = part.state.status;
  const resolvedPatchModel = useMemo(
    () => (patchModel === undefined ? buildToolPatchModel(part) : patchModel),
    [part, patchModel]
  );
  const resultRowsOwnViewport =
    !resolvedPatchModel &&
    resultModel !== undefined &&
    resultModel.rows.length > 0 &&
    (part.tool === 'glob' || part.tool === 'grep' || part.tool === 'list');
  const header = useMemo(() => {
    if (!resolvedPatchModel && !resultRowsOwnViewport) {
      return undefined;
    }
    const hasStatus = status === 'pending' || status === 'running';
    const hasImages = getToolImageAttachments(part).length > 0;
    const hasFiles = getToolFileAttachments(part).length > 0;
    if (!previewNotice && !hasStatus && !hasImages && !hasFiles) {
      return undefined;
    }
    return (
      <View className="gap-2">
        {previewNotice}
        {status === 'pending' ? (
          <Text className="text-xs text-muted-foreground">{t('agentChat.partDetail.pending')}</Text>
        ) : null}
        {status === 'running' ? (
          <Text className="text-xs text-muted-foreground">{t('agentChat.partDetail.running')}</Text>
        ) : null}
        {hasImages ? (
          <ToolCardImageAttachments
            part={part}
            imageFailed={imageFailed}
            onImageError={onImageError}
          />
        ) : null}
        {hasFiles ? <ToolCardFileAttachments part={part} /> : null}
      </View>
    );
  }, [
    resolvedPatchModel,
    resultRowsOwnViewport,
    previewNotice,
    status,
    part,
    imageFailed,
    onImageError,
    t,
  ]);
  const previewError =
    resolvedPatchModel && part.state.status === 'error' ? part.state.error : undefined;
  const footer = useMemo(
    () =>
      previewError ? (
        <View className="gap-2">
          <ToolErrorText error={previewError} />
        </View>
      ) : null,
    [previewError]
  );

  if (resolvedPatchModel) {
    return (
      <ToolPatchPreview
        model={resolvedPatchModel}
        partId={part.id}
        header={header}
        footer={footer}
      />
    );
  }

  if (resultRowsOwnViewport) {
    return (
      <View className="flex-1">
        {renderToolBody(part, {
          resultModel,
          readDisplay,
          todoModel,
          resultHeader: header,
        })}
      </View>
    );
  }

  return (
    <View className="gap-2">
      {status === 'pending' ? (
        <Text className="text-xs text-muted-foreground">{t('agentChat.partDetail.pending')}</Text>
      ) : null}
      {status === 'running' ? (
        <Text className="text-xs text-muted-foreground">{t('agentChat.partDetail.running')}</Text>
      ) : null}
      {getToolImageAttachments(part).length > 0 ? (
        <ToolCardImageAttachments
          part={part}
          imageFailed={imageFailed}
          onImageError={onImageError}
        />
      ) : null}
      {getToolFileAttachments(part).length > 0 ? <ToolCardFileAttachments part={part} /> : null}
      {renderToolBody(part, { resultModel, readDisplay, todoModel })}
    </View>
  );
}
