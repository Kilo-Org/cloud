import { type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useEffect } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ScreenHeader } from '@/components/screen-header';

import { useOpenPartDetail } from './open-part-detail-context';
import { PartDetailSheetHost } from './part-detail-sheet-host';

type ToolOutputFixtureOpen =
  | 'bash'
  | 'generic'
  | 'bash-error'
  | 'bash-escape-error'
  | 'generic-empty';

const SESSION = 'tool-output-fixture';

const bashPart: ToolPart = {
  id: 'tool-output-bash',
  sessionID: SESSION,
  messageID: 'tool-output-answer',
  type: 'tool',
  callID: 'tool-output-bash-call',
  tool: 'bash',
  state: {
    status: 'completed',
    input: { command: 'npm test' },
    output:
      '\u001B[31mFAIL\u001B[0m src/example.test.ts\n' +
      '\u001B[32m10%\u001B[0m\r\u001B[32m50%\u001B[0m\r\u001B[32m100%\u001B[0m\n' +
      '\u001B[32mDone\u001B[0m',
    title: 'npm test',
    metadata: {},
    time: { start: 0, end: 1 },
  },
};

const genericPart: ToolPart = {
  id: 'tool-output-generic',
  sessionID: SESSION,
  messageID: 'tool-output-answer',
  type: 'tool',
  callID: 'tool-output-generic-call',
  tool: 'custom_tool',
  state: {
    status: 'completed',
    input: {},
    output:
      '\u001B[33m10%\u001B[0m\r\u001B[33m60%\u001B[0m\r\u001B[33m100%\u001B[0m\n' +
      '\u001B[32mReady\u001B[0m',
    title: 'custom_tool',
    metadata: {},
    time: { start: 0, end: 1 },
  },
};

const bashErrorPart: ToolPart = {
  id: 'tool-output-bash-error',
  sessionID: SESSION,
  messageID: 'tool-output-answer',
  type: 'tool',
  callID: 'tool-output-bash-error-call',
  tool: 'bash',
  state: {
    status: 'error',
    input: { command: 'npm test' },
    error: '\u001B[31m10%\u001B[0m\r\u001B[31mTests failed\u001B[0m',
    time: { start: 0, end: 1 },
  },
};

const bashEscapeErrorPart: ToolPart = {
  id: 'tool-output-bash-escape-error',
  sessionID: SESSION,
  messageID: 'tool-output-answer',
  type: 'tool',
  callID: 'tool-output-bash-escape-error-call',
  tool: 'bash',
  state: {
    status: 'error',
    input: { command: 'npm test' },
    error: '\u001B[31m\u001B[0m',
    time: { start: 0, end: 1 },
  },
};

const genericEmptyPart: ToolPart = {
  id: 'tool-output-generic-empty',
  sessionID: SESSION,
  messageID: 'tool-output-answer',
  type: 'tool',
  callID: 'tool-output-generic-empty-call',
  tool: 'custom_tool',
  state: {
    status: 'completed',
    input: {},
    output: '\u001B[31m\u001B[0m\r\u001B[0m',
    title: 'custom_tool',
    metadata: {},
    time: { start: 0, end: 1 },
  },
};

function buildMessages(part: ToolPart): StoredMessage[] {
  return [
    {
      info: {
        id: 'tool-output-answer',
        sessionID: SESSION,
        role: 'assistant',
        time: { created: 0, completed: 1 },
        parentID: 'tool-output-question',
        modelID: '',
        providerID: '',
        mode: 'code',
        agent: 'fixture',
        path: { cwd: '', root: '' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [part],
    },
  ];
}

const messagesByOpen = {
  bash: buildMessages(bashPart),
  generic: buildMessages(genericPart),
  'bash-error': buildMessages(bashErrorPart),
  'bash-escape-error': buildMessages(bashEscapeErrorPart),
  'generic-empty': buildMessages(genericEmptyPart),
} satisfies Record<ToolOutputFixtureOpen, StoredMessage[]>;

function OpenInitialPart({ partId }: Readonly<{ partId: string }>) {
  const open = useOpenPartDetail();
  useEffect(() => {
    open?.(partId);
  }, [open, partId]);
  return null;
}

/**
 * Development fixture for terminal output cleanup in tool detail cards. Opens
 * the real sheet on a bash result, a generic result, a bash error, a bash error
 * that is empty after normalization, and a generic result whose output is empty
 * after normalization.
 */
export function ToolOutputFixture({ open = 'bash' }: Readonly<{ open?: ToolOutputFixtureOpen }>) {
  const { t } = useTranslation();
  const part = {
    bash: bashPart,
    generic: genericPart,
    'bash-error': bashErrorPart,
    'bash-escape-error': bashEscapeErrorPart,
    'generic-empty': genericEmptyPart,
  }[open];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.details')} />
      <PartDetailSheetHost messages={messagesByOpen[open]}>
        <OpenInitialPart partId={part.id} />
      </PartDetailSheetHost>
    </View>
  );
}
