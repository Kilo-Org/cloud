/**
 * Shared CLI argument parsing for kilo-read. Zero imports (in particular, no
 * import of `kilo-read.mjs`) so there is no circular dependency: every command
 * module imports this file, and `kilo-read.mjs` imports the command modules.
 *
 * Unlike `node:util` `parseArgs` in strict mode, a `type: 'string'` option
 * consumes the next argv token verbatim even when it starts with `-`, so
 * `--param -1`, `--query -is:resolved`, `--query --json`, and `--prefix -foo`
 * all work. A missing value is rejected only at end of argv, which keeps
 * `--param ""` (explicit empty string) distinct from a missing value.
 */

export function integerOption(value, name, { min, max }) {
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

export function formatOption(values) {
  const selected = ['json', 'csv', 'table'].filter(name => values[name]);
  if (selected.length > 1) {
    throw new Error('--json, --csv, and --table cannot be used together.');
  }
  return selected[0] ?? 'table';
}

const LONG_NAME_RE = /^[A-Za-z][\w-]*$/;
const FLAG_TOKEN_RE = /^--?[A-Za-z][\w-]*$/;

/**
 * Parses `args` against `spec.options`: a map of long flag names to
 * `{ type: 'string' | 'boolean', short?: string, multiple?: boolean }`.
 * Supports `--flag val`, `--flag=val`, short flags (`-p val`, `-p=val`), and
 * `--` end-of-options. Unknown flag-like tokens are rejected, except tokens
 * `spec.isPositionalToken` accepts. Repeated non-`multiple` flags are rejected.
 * Returns `{ values, positionals, origin }`.
 */
export function parseCommandArgs(args, defaultOrigin, spec = {}) {
  const options = spec.options ?? {};
  const byShort = new Map();
  for (const [name, option] of Object.entries(options)) {
    if (option.short) byShort.set(option.short, name);
  }
  const values = {};
  const seen = new Set();
  const positionals = [];
  let endOfOptions = false;

  const assign = (name, value) => {
    const option = options[name];
    if (seen.has(name) && !option.multiple) {
      throw new Error(`Duplicate option: --${name}`);
    }
    seen.add(name);
    if (option.multiple) {
      (values[name] ??= []).push(value);
    } else {
      values[name] = value;
    }
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfOptions = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if (!LONG_NAME_RE.test(name)) {
        // E.g. a SQL query starting with a `--` comment: not a flag token.
        positionals.push(token);
        continue;
      }
      const option = Object.hasOwn(options, name) ? options[name] : undefined;
      if (option === undefined) {
        // Unrecognized multiline tokens (e.g. `"--trace=recent\nSELECT 1"`) are SQL comments, not flags.
        if (token.includes('\n') || token.includes('\r') || spec.isPositionalToken?.(token)) {
          positionals.push(token);
          continue;
        }
        throw new Error(`Unknown option: --${name}`);
      }
      if (option.type === 'boolean') {
        if (eq !== -1) throw new Error(`--${name} does not take a value.`);
        assign(name, true);
      } else if (eq !== -1) {
        assign(name, token.slice(eq + 1));
      } else if (i + 1 < args.length) {
        assign(name, args[++i]);
      } else {
        throw new Error(`--${name} requires a value.`);
      }
      continue;
    }
    if (token.length > 1 && token[0] === '-' && /[A-Za-z]/.test(token[1])) {
      const short = token[1];
      const name = byShort.get(short);
      if (name === undefined) {
        if (spec.isPositionalToken?.(token)) {
          positionals.push(token);
          continue;
        }
        if (FLAG_TOKEN_RE.test(token.split('=')[0])) {
          throw new Error(`Unknown option: -${short}`);
        }
        positionals.push(token);
        continue;
      }
      const option = options[name];
      const rest = token.slice(2);
      if (option.type === 'boolean') {
        if (rest.startsWith('=')) throw new Error(`--${name} does not take a value.`);
        if (rest !== '') throw new Error(`Unknown option: -${rest[0]}`);
        assign(name, true);
      } else if (rest.startsWith('=')) {
        assign(name, rest.slice(1));
      } else if (rest !== '') {
        assign(name, rest);
      } else if (i + 1 < args.length) {
        assign(name, args[++i]);
      } else {
        throw new Error(`--${name} requires a value.`);
      }
      continue;
    }
    positionals.push(token);
  }

  return {
    values,
    positionals,
    origin: (values.origin ?? defaultOrigin ?? '').replace(/\/+$/, ''),
  };
}

const QUERY_OPTIONS = {
  json: { type: 'boolean' },
  csv: { type: 'boolean' },
  table: { type: 'boolean' },
  'max-rows': { type: 'string' },
  'timeout-ms': { type: 'string' },
  file: { type: 'string', short: 'f' },
  origin: { type: 'string' },
  service: { type: 'string' },
};

/**
 * Parses the options shared by the tabular query commands (`sql`, `explain`,
 * `ae`, `apl`). `extraSpec.options` adds command-specific options;
 * `extraSpec.omit` drops base options a command does not support (e.g.
 * `explain` has no `--csv`/`--table`/`--max-rows`).
 */
// C1 controls and bidi controls survive JSON.stringify verbatim and can spoof terminal
// display. On a TTY, escape them as \uXXXX in the serialized text: the escapes sit inside
// JSON string literals, so decoded values are unchanged while the terminal sees inert text.
const DISPLAY_CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0x80)}-${String.fromCharCode(0x9f)}` +
    `\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]`,
  'g'
);
export function escapeDisplayJson(text) {
  return text.replace(
    DISPLAY_CONTROL_RE,
    ch => `\\u${ch.codePointAt(0).toString(16).padStart(4, '0')}`
  );
}
export function stringifyForDisplay(value, stdout) {
  const text = JSON.stringify(value, null, 2);
  return stdout?.isTTY ? escapeDisplayJson(text) : text;
}

export function parseQueryArgs(args, defaultOrigin, extraSpec = {}) {
  const options = { ...QUERY_OPTIONS, ...extraSpec.options };
  for (const name of extraSpec.omit ?? []) delete options[name];
  return parseCommandArgs(args, defaultOrigin, {
    ...extraSpec,
    options,
  });
}
