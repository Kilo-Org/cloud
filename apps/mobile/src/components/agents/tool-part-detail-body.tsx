import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/ui/text';

import { SuggestToolCardBody } from './suggest-tool-card';
import { getToolFileAttachments, getToolImageAttachments } from './tool-card-attachments';
import { ToolCardFileAttachments } from './tool-card-file-attachments';
import { ToolCardImageAttachments } from './tool-card-image-attachments';
import { type ResultRowsModel } from './tool-list-model';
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

function renderToolBody(part: ToolPart, resultRowsModel?: ResultRowsModel): React.ReactNode {
  switch (part.tool) {
    case 'read': {
      return <ReadToolCardBody part={part} />;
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
      return <GlobToolCardBody part={part} resultRowsModel={resultRowsModel} />;
    }
    case 'grep': {
      return <GrepToolCardBody part={part} resultRowsModel={resultRowsModel} />;
    }
    case 'websearch':
    case 'codesearch':
    case 'webfetch': {
      return <WebSearchToolCardBody part={part} />;
    }
    case 'list': {
      return <ListToolCardBody part={part} resultRowsModel={resultRowsModel} />;
    }
    case 'patch':
    case 'apply_patch': {
      return <PatchToolCardBody part={part} />;
    }
    case 'todoread':
    case 'todowrite': {
      return <TodoToolCardBody part={part} />;
    }
    case 'task': {
      return <TaskToolCardBody part={part} />;
    }
    case 'suggest': {
      return <SuggestToolCardBody part={part} />;
    }
    default: {
      return <GenericToolCardBody part={part} />;
    }
  }
}

export function ToolPartDetailBody({
  part,
  imageFailed,
  onImageError,
  resultRowsModel,
}: Readonly<{
  part: ToolPart;
  imageFailed?: boolean;
  onImageError?: (uri: string) => void;
  resultRowsModel?: ResultRowsModel;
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
      {renderToolBody(part, resultRowsModel)}
    </View>
  );
}
