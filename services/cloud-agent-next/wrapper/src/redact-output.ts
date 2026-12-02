import type { ProcessOutputStream } from './utils.js';

const REDACTED = '[REDACTED]';
const CONFIG_ENV_NAME = /^(?:KILO_AUTH_CONTENT|KILO_CONFIG_CONTENT|OPENCODE_CONFIG_CONTENT)$/i;
const SECRET_NAME =
  /secret|token|password|passphrase|credential|(?:api|private|access)[_-]?key|authorization|cookie|^(?:key|access|refresh)$/i;
const MAX_OUTPUT_LINE_LENGTH = 64 * 1024;
const MAX_REDACTED_CHUNK_LENGTH = 2048;

const SECRET_PATTERNS: { pattern: RegExp; replacement: string }[] = [
  {
    pattern: /\b((?:KILO_AUTH|KILO_CONFIG|OPENCODE_CONFIG)_CONTENT)\s*=\s*[^\r\n]+/gi,
    replacement: `$1=${REDACTED}`,
  },
  {
    pattern: /("(?:KILO_AUTH|KILO_CONFIG|OPENCODE_CONFIG)_CONTENT"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
    replacement: `$1"${REDACTED}"`,
  },
  {
    // Compact JWS/JWT, for example sandbox transfer grants renewed at runtime.
    // Keep the prefix in the replacement; try only the first JWT start in each segment.
    pattern:
      /(?<![A-Za-z0-9_-])(?=([A-Za-z0-9_-]*?)\beyJ)\1eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{16,}/g,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(Authorization\s*:\s*Bearer\s+)(\S+)/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(Authorization\s*:\s*Basic\s+)(\S+)/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(Authorization\s*:)(?!\s*(?:Bearer|Basic)\b)(\s*)[^\r\n]+/gi,
    replacement: `$1$2${REDACTED}`,
  },
  {
    pattern:
      /^([^\S\r\n\u2028\u2029]*(?=[A-Za-z0-9_-]*(?:secret|token|password|passphrase|credential|api[_-]?key|private[_-]?key|access[_-]?key))[A-Za-z0-9_-]+\s*:[ \t]*)\S[^\r\n]*/gim,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern:
      /(("|')(?=[A-Za-z0-9_.-]*(?:secret|token|password|passphrase|credential|api[_-]?key|private[_-]?key|access[_-]?key|authorization|cookie))[A-Za-z0-9_.-]+\2\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,
    replacement: `$1"${REDACTED}"`,
  },
  {
    pattern: /(("|')(?:key|access|refresh)\2\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,
    replacement: `$1"${REDACTED}"`,
  },
  {
    pattern:
      /(?<!\\)(\\+"(?=[A-Za-z0-9_.-]*(?:secret|token|password|passphrase|credential|key|authorization|cookie|access|refresh))[A-Za-z0-9_.-]+\\+"\s*:\s*)[^\r\n]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    // The lookahead selects the first URL in a run without retrying from later prefixes.
    pattern:
      /(?<![^\s<>"'\\?])(?=([^\s<>"'\\?]*?)https?:\/\/)\1(https?:\/\/[^\s<>"'\\?]+)\?[^\s<>"'\\]*/gi,
    replacement: `$1$2?${REDACTED}`,
  },
  {
    pattern: /(https?:\/\/)[^\s/@]+@/gi,
    replacement: `$1${REDACTED}@`,
  },
  {
    pattern: /((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    // Match each complete name once, including hyphens before the original word boundary.
    pattern:
      /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*(?:SECRET|TOKEN|PASSWORD|PASSPHRASE|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY))([A-Za-z0-9_-]+)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/gi,
    replacement: `$1=${REDACTED}`,
  },
  {
    // Commit to the first flag prefix in a name run. A later prefix cannot reach a different suffix.
    pattern:
      /(?<![A-Za-z0-9-])(?=([A-Za-z0-9-]*?)--)\1(--(?=[A-Za-z0-9-]*(?:token|password|secret|key|apikey|api-key|passphrase|credential))[A-Za-z0-9-]+(?:\s+|=))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/gi,
    replacement: `$1$2${REDACTED}`,
  },
  {
    // npm credential keys (`_authToken`, base64 `_auth`, `_password`) can be
    // separated from their value by whitespace or `=`.
    pattern:
      /(\b_(?:authToken|auth|password)(?:\s*=\s*|\s+))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    // curl/basic-auth shorthand carries the credential as user:password. A
    // bare `-u <name>` (for example `git push -u origin`) is not a credential.
    pattern:
      /(^|\s)((?:-u|--user)(?:\s+|=))(?:"[^":\r\n]*:[^"\r\n]*"|'[^':\r\n]*:[^'\r\n]*'|[^\s\r\n:]+:[^\s\r\n]+)/gi,
    replacement: `$1$2${REDACTED}`,
  },
];

export function redactSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let result = text;
  for (const secret of knownSecrets) {
    if (secret) result = result.replaceAll(secret, REDACTED);
  }
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Collects named secrets and credentials inside known configuration JSON.
 * Explicit secretEnvKeys retain opaque values; malformed configurations do too.
 */
export function collectSecretValues(
  environment: Record<string, string | undefined>,
  additionalEnvironments: readonly Record<string, string | undefined>[] = [],
  secretEnvKeys: readonly string[] = []
): string[] {
  const sources = [environment, ...additionalEnvironments];
  const secrets = new Set<string>();
  const remember = (value: string): void => {
    if (!value) return;
    secrets.add(value);
  };
  const collect = (value: unknown, inMcp = false, mcpCredentialValues = false): void => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item, inMcp, mcpCredentialValues);
    } else if (isRecord(value)) {
      for (const [name, child] of Object.entries(value)) {
        if (typeof child === 'string' && (mcpCredentialValues || SECRET_NAME.test(name))) {
          remember(child);
        } else {
          collect(
            child,
            inMcp || name === 'mcp',
            inMcp && (name === 'headers' || name === 'environment')
          );
        }
      }
    }
  };
  for (const source of sources) {
    for (const [name, value] of Object.entries(source)) {
      if (!value) continue;
      if (CONFIG_ENV_NAME.test(name)) {
        try {
          const parsed: unknown = JSON.parse(value);
          if (isRecord(parsed) || Array.isArray(parsed)) collect(parsed);
          else remember(value);
        } catch {
          remember(value);
        }
      } else if (SECRET_NAME.test(name)) {
        remember(value);
      }
    }
  }
  for (const key of secretEnvKeys) {
    for (let index = sources.length - 1; index >= 0; index -= 1) {
      const value = sources[index][key];
      if (typeof value === 'string' && value) {
        remember(value);
        break;
      }
    }
  }
  return [...secrets];
}

export function createSecretValueRedactor(values: Iterable<string>): (text: string) => string {
  const secrets = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    secrets.add(value);
    secrets.add(JSON.stringify(value).slice(1, -1));
    if (value.length >= 8) {
      if (value.isWellFormed()) secrets.add(encodeURIComponent(value));
      secrets.add(Buffer.from(value).toString('base64'));
      secrets.add(Buffer.from(value).toString('base64url'));
      secrets.add(Buffer.from(value).toString('hex'));
    }
    for (const line of value.split(/\r?\n/)) {
      if (line.trim()) secrets.add(line.trim());
    }
    const authorization = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value);
    if (authorization?.[1]) secrets.add(authorization[1]);
  }
  const known = [...secrets].sort((left, right) => right.length - left.length);
  return text => redactSecrets(text, known);
}

export function createSecretRedactor(
  environment: Record<string, string | undefined>,
  additionalEnvironments: readonly Record<string, string | undefined>[] = [],
  secretEnvKeys: readonly string[] = []
): (text: string) => string {
  const values = collectSecretValues(environment, additionalEnvironments, secretEnvKeys);
  // Setup output can mask whole configurations without retaining every historical copy.
  for (const source of [environment, ...additionalEnvironments]) {
    for (const [name, value] of Object.entries(source)) {
      if (value && CONFIG_ENV_NAME.test(name)) values.push(value);
    }
  }
  return createSecretValueRedactor(values);
}

export function createOutputRedactor(
  redact: (text: string) => string,
  emit: (text: string) => void
): { onOutput: (stream: ProcessOutputStream, output: string) => void; flush: () => void } {
  const buffers: Record<ProcessOutputStream, string | null> = { stdout: '', stderr: '' };
  const send = (text: string): void => {
    const safe = redact(text);
    for (let offset = 0; offset < safe.length; offset += MAX_REDACTED_CHUNK_LENGTH) {
      emit(safe.slice(offset, offset + MAX_REDACTED_CHUNK_LENGTH));
    }
  };
  return {
    onOutput(stream, output) {
      let buffer = buffers[stream];
      const completed: string[] = [];
      const lines = output.split('\n');
      for (const [index, line] of lines.entries()) {
        if (buffer !== null) {
          if (buffer.length + line.length > MAX_OUTPUT_LINE_LENGTH) {
            completed.push('[setup output truncated]\n');
            buffer = null;
          } else {
            buffer += line;
          }
        }
        if (index < lines.length - 1) {
          if (buffer !== null) completed.push(`${buffer}\n`);
          buffer = '';
        }
      }
      buffers[stream] = buffer;
      if (completed.length) send(completed.join(''));
    },
    flush() {
      for (const stream of ['stdout', 'stderr'] as const) {
        const buffer = buffers[stream];
        if (buffer) send(buffer);
        buffers[stream] = '';
      }
    },
  };
}
