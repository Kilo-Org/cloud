import {
  type AssistantMessage,
  type Part,
  type StoredMessage,
  type UserMessage,
} from '@kilocode/cloud-agent-sdk';

export function userInfo(overrides: Partial<UserMessage> = {}): UserMessage {
  return {
    id: 'u-1',
    sessionID: 'ses-1',
    role: 'user',
    time: { created: 1_700_000_000_000 },
    agent: 'test',
    model: { providerID: 'kilo', modelID: 'claude-sonnet-4' },
    ...overrides,
  };
}

export function assistantInfo(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id: 'msg-1',
    sessionID: 'ses-1',
    role: 'assistant',
    time: { created: 1_700_000_000_000 },
    parentID: 'msg-0',
    modelID: 'claude-sonnet-4',
    providerID: 'kilo',
    mode: 'code',
    agent: 'test',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    ...overrides,
  };
}

export function textPart(text: string, id = 'p-text', messageID = 'msg-1'): Part {
  return {
    id,
    sessionID: 'ses-1',
    messageID,
    type: 'text',
    text,
  };
}

export function textPartWithTime(
  text: string,
  time: { start: number; end?: number },
  ids: { id?: string; messageID?: string } = {}
): Part {
  return {
    id: ids.id ?? 'p-text-time',
    sessionID: 'ses-1',
    messageID: ids.messageID ?? 'msg-1',
    type: 'text',
    text,
    time,
  };
}

export function storedMessage(
  info: AssistantMessage | UserMessage,
  parts: Part[] = []
): StoredMessage {
  return { info, parts };
}
