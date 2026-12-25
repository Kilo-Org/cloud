export type CodeReviewStreamEventInput = {
  streamEventType: string;
  timestamp: string;
  data: unknown;
};

export type DecodedCodeReviewStreamEvent =
  | { kind: 'lifecycle'; timestamp: string; eventType: string }
  | { kind: 'error'; timestamp: string; message: string | undefined }
  | { kind: 'status'; timestamp: string; status: string }
  | {
      kind: 'tool';
      timestamp: string;
      toolName: string;
      failed: boolean;
      detail: string | undefined;
      key: string | undefined;
    }
  | { kind: 'text'; timestamp: string; text: string; key: string | undefined }
  | { kind: 'session-status'; timestamp: string; status: string }
  | { kind: 'session-error'; timestamp: string; error: string | undefined };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function partStateStatus(state: unknown): string | undefined {
  const direct = asString(state);
  if (direct !== undefined) return direct;
  if (isRecord(state)) return asString(state['status']);
  return undefined;
}

function partStateInput(state: unknown): Record<string, unknown> | undefined {
  if (!isRecord(state) || !isRecord(state['input'])) return undefined;
  return state['input'];
}

function toolDetail(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  const filePath = input['filePath'] ?? input['file_path'] ?? input['path'];
  const command = input['command'];
  const query = input['query'] ?? input['pattern'];
  const pathString = asString(filePath);
  if (pathString !== undefined) return pathString;
  const commandString = asString(command);
  if (commandString !== undefined) return commandString;
  const queryString = asString(query);
  if (queryString !== undefined) return queryString;
  return undefined;
}

function sessionStatusLabel(status: unknown): string | undefined {
  const direct = asString(status);
  if (direct !== undefined) return direct;
  if (isRecord(status)) return asString(status['type']);
  return undefined;
}

function partKey(part: Record<string, unknown>): string | undefined {
  const id = asString(part['id']);
  return id === undefined || id === '' ? undefined : id;
}

function isCompletedStatus(status: string | undefined): boolean {
  return status === 'complete' || status === 'completed';
}

/**
 * Extract a readable message from string or nested object error payloads
 * (`{ data: { message } }`, `{ message }`, or `{ error }`).
 */
export function extractCodeReviewErrorMessage(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value;
  if (depth >= 4 || !isRecord(value)) return undefined;
  const nestedData = value['data'];
  if (isRecord(nestedData)) {
    const nestedMessage = extractCodeReviewErrorMessage(nestedData, depth + 1);
    if (nestedMessage !== undefined) return nestedMessage;
  } else if (typeof nestedData === 'string') {
    return nestedData;
  }
  const message = asString(value['message']);
  if (message !== undefined) return message;
  if ('error' in value) {
    return extractCodeReviewErrorMessage(value['error'], depth + 1);
  }
  return undefined;
}

function decodeKilocodeEvent(
  timestamp: string,
  payload: Record<string, unknown>
): DecodedCodeReviewStreamEvent | null {
  const type = asString(payload['type']);
  const properties = isRecord(payload['properties']) ? payload['properties'] : undefined;
  if (type === undefined || properties === undefined) return null;

  if (type === 'message.part.updated') {
    const part = isRecord(properties['part']) ? properties['part'] : undefined;
    if (!part) return null;
    const partType = part['type'];

    if (partType === 'tool') {
      const toolName =
        (typeof part['tool'] === 'string' && part['tool']) ||
        (typeof part['name'] === 'string' && part['name']) ||
        undefined;
      const status = partStateStatus(part['state']);
      const key = partKey(part);
      if (!toolName || !status || status === 'pending') return null;
      const isRunning = status === 'running';
      const isTerminal = isCompletedStatus(status) || status === 'error';
      if (!isRunning && !isTerminal) return null;
      if (isRunning && !key) return null;
      const detail = toolDetail(
        partStateInput(part['state']) ?? (isRecord(part['input']) ? part['input'] : undefined)
      );
      return {
        kind: 'tool',
        timestamp,
        toolName,
        failed: status === 'error',
        detail,
        key,
      };
    }

    if (partType === 'text') {
      const text = asString(part['text']);
      if (text && text.trim()) {
        return { kind: 'text', timestamp, text, key: partKey(part) };
      }
      return null;
    }
    return null;
  }

  if (type === 'session.status') {
    const status = sessionStatusLabel(properties['status']);
    if (status === undefined) return null;
    return { kind: 'session-status', timestamp, status };
  }

  if (type === 'session.error') {
    return {
      kind: 'session-error',
      timestamp,
      error: extractCodeReviewErrorMessage(properties['error']),
    };
  }

  return null;
}

/**
 * Decode a cloud-agent stream event into a runtime-neutral shape. Clients keep
 * their own localized presentation while sharing the wire-shape parsing.
 */
export function decodeCodeReviewStreamEvent(
  event: CodeReviewStreamEventInput
): DecodedCodeReviewStreamEvent | null {
  const { streamEventType, timestamp, data } = event;
  const payload = isRecord(data) ? data : undefined;

  if (
    streamEventType === 'started' ||
    streamEventType === 'complete' ||
    streamEventType === 'interrupted'
  ) {
    return { kind: 'lifecycle', timestamp, eventType: streamEventType };
  }
  if (streamEventType === 'error') {
    return {
      kind: 'error',
      timestamp,
      message: payload ? extractCodeReviewErrorMessage(payload) : undefined,
    };
  }
  if (streamEventType === 'kilocode' && payload) {
    return decodeKilocodeEvent(timestamp, payload);
  }
  if (streamEventType === 'status') {
    const status = sessionStatusLabel(payload?.['status']);
    if (status) {
      return { kind: 'status', timestamp, status };
    }
  }
  return null;
}
