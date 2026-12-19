import { redactSensitiveHeaders } from '@kilocode/worker-utils/redact-headers';

type WebhookRequest = {
  body: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  queryString: string | null;
  sourceIp: string | null;
  timestamp: string;
};

const MAX_PRETTY_JSON_DEPTH = 64;
const MAX_PRETTY_JSON_SIZE = 1024 * 1024;

export function renderPromptTemplate(template: string, request: WebhookRequest): string {
  const resolved = new Map<string, string>();

  const resolve = (name: string): string | undefined => {
    const cached = resolved.get(name);
    if (cached !== undefined) return cached;

    let value: string;
    switch (name) {
      case 'body':
        value = request.body;
        break;
      case 'bodyJson':
        value = tryPrettyJson(request.body);
        break;
      case 'method':
        value = request.method;
        break;
      case 'path':
        value = request.path;
        break;
      case 'headers':
        // Headers are already redacted by TriggerDO.captureRequest before DB storage.
        // No extraHeaders needed here — this function only receives pre-redacted records.
        value = JSON.stringify(redactSensitiveHeaders(request.headers), null, 2);
        break;
      case 'query':
        value = request.queryString ?? '';
        break;
      case 'sourceIp':
        value = request.sourceIp ?? 'unknown';
        break;
      case 'timestamp':
        value = request.timestamp;
        break;
      case 'scheduledTime':
        value = request.method === 'SCHEDULED' ? request.timestamp : '';
        break;
      default:
        return undefined;
    }

    resolved.set(name, value);
    return value;
  };

  // Single pass, so placeholders inside untrusted request data are never expanded.
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => resolve(name) ?? match);
}

function tryPrettyJson(value: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }

  if (!fitsPrettyJsonBudget(parsed)) return value;

  try {
    return JSON.stringify(parsed, null, 2);
  } catch {
    return value;
  }
}

/**
 * Upper-bound the size and nesting depth of `JSON.stringify(value, null, 2)`
 * with an iterative traversal so a small body cannot expand past the
 * Worker isolate memory limit while pretty-printing.
 */
function fitsPrettyJsonBudget(root: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let size = 0;

  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;

    if (depth > MAX_PRETTY_JSON_DEPTH) return false;

    if (value === null || typeof value !== 'object') {
      size += primitiveJsonSize(value);
      if (size > MAX_PRETTY_JSON_SIZE) return false;
      continue;
    }

    if (Array.isArray(value)) {
      const length = value.length;
      if (length === 0) {
        size += 2;
      } else {
        size += 2 + (length - 1) + (length + 1) + (length * (depth + 1) + depth) * 2;
        if (size > MAX_PRETTY_JSON_SIZE) return false;
        for (let i = 0; i < length; i++) {
          stack.push({ value: value[i], depth: depth + 1 });
        }
      }
    } else {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) {
        size += 2;
      } else {
        const count = entries.length;
        size += 2 + (count - 1) + (count + 1) + (count * (depth + 1) + depth) * 2;
        if (size > MAX_PRETTY_JSON_SIZE) return false;
        for (const [key, entry] of entries) {
          size += JSON.stringify(key).length + 2;
          if (size > MAX_PRETTY_JSON_SIZE) return false;
          stack.push({ value: entry, depth: depth + 1 });
        }
      }
    }

    if (size > MAX_PRETTY_JSON_SIZE) return false;
  }

  return true;
}

function primitiveJsonSize(value: unknown): number {
  if (typeof value === 'string') return JSON.stringify(value).length;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).length;
  return 4;
}
