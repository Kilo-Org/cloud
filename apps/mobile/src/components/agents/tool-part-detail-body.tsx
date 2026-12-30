import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';

import { SuggestToolCardBody } from './suggest-tool-card';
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
import { resolveToolPresentationKind } from './tool-presentation';

function renderToolBody(
  part: ToolPart,
  {
    resultModel,
    readDisplay,
    todoModel,
  }: {
    resultModel?: ResultRowsModel;
    readDisplay?: ReadFileDisplay | null;
    todoModel?: TodoListModel | null;
  }
): React.ReactNode {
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
      return <GlobToolCardBody part={part} resultModel={resultModel} />;
    }
    case 'grep': {
      return <GrepToolCardBody part={part} resultModel={resultModel} />;
    }
    case 'websearch': {
      return <WebSearchToolCardBody part={part} />;
    }
    case 'list': {
      return <ListToolCardBody part={part} resultModel={resultModel} />;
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
}: Readonly<{
  part: ToolPart;
  resultModel?: ResultRowsModel;
  readDisplay?: ReadFileDisplay | null;
  todoModel?: TodoListModel | null;
  imageFailed?: boolean;
  onImageError?: (uri: string) => void;
}>) {
  const { t } = useTranslation();
  const status = part.state.status;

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
