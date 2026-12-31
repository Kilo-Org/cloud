/**
 * Pure view-model helpers for the profile MCP servers screen.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-mcp-model.test.ts`. The screen owns rendering and the
 * network calls; this module owns the row projection, the add/edit form state,
 * the client-side validation that runs before a `createMcp`/`updateMcp`, and
 * the payload the mutations send.
 *
 * The source type is structural, so a test needs no tRPC type and the screen
 * passes the `agentProfiles.get` result straight in. The payload mirrors the
 * server's `mcpServerFullInputSchema`; the screen hands it to the mutation and
 * TypeScript checks it against the tRPC input there.
 */

import {
  formatMcpCommand,
  formatMcpRecord,
  MAX_MCP_COMMAND_ARG_LENGTH,
  MAX_MCP_COMMAND_ARGS,
  MAX_MCP_ENV_OR_HEADER_KEY_LENGTH,
  MAX_MCP_ENV_OR_HEADER_VALUE_LENGTH,
  MAX_MCP_ENV_OR_HEADERS,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_MCP_TIMEOUT_MS,
  MCP_SERVER_NAME_PATTERN,
  type McpServerInput,
  MIN_MCP_TIMEOUT_MS,
  parseMcpCommand,
  parseMcpRecord,
  validateMcpUrl,
} from '@kilocode/app-shared/agent-profile';

export {
  formatMcpCommand as formatCommand,
  parseMcpCommand as commandParts,
} from '@kilocode/app-shared/agent-profile';

/** The fields of an MCP server the screen reads. Structural, so tests are easy. */
export type McpServerSource = Readonly<{
  id: string;
  name: string;
  type: 'local' | 'remote';
  enabled: boolean;
  timeout: number | null;
  config: Readonly<{
    command?: readonly string[];
    url?: string;
    environment?: Readonly<Record<string, string>>;
    headers?: Readonly<Record<string, string>>;
  }>;
}>;

/** One MCP server row as the screen renders it. */
export type McpServerRow = Readonly<{
  id: string;
  name: string;
  type: 'local' | 'remote';
  enabled: boolean;
  /** The command line (local) or URL (remote); empty when the config is odd. */
  summary: string;
  /** How many env (local) or header (remote) keys the server carries. */
  secretCount: number;
}>;

/**
 * The number of env/header keys on the server, matching the web editor's
 * `countSecretValues`: local servers count `environment`, remote count
 * `headers`. GET responses mask every value, so the count is all the row can
 * show about them.
 */
export function countSecretValues(server: McpServerSource): number {
  if (server.type === 'local') {
    return Object.keys(server.config.environment ?? {}).length;
  }
  return Object.keys(server.config.headers ?? {}).length;
}

/** The command line (local) or URL (remote) the row shows under the name. */
export function mcpServerSummary(server: McpServerSource): string {
  if (server.type === 'local') {
    return formatMcpCommand(server.config.command ?? []);
  }
  return server.config.url ?? '';
}

/** Project the profile's MCP servers into the rows the list renders. */
export function mcpServerRows(servers: readonly McpServerSource[]): McpServerRow[] {
  return servers.map(server => ({
    id: server.id,
    name: server.name,
    type: server.type,
    enabled: server.enabled,
    summary: mcpServerSummary(server),
    secretCount: countSecretValues(server),
  }));
}

export type McpFormType = 'local' | 'remote';

/** The add/edit form fields. All strings; the sheet owns the refs. */
export type McpFormState = Readonly<{
  name: string;
  type: McpFormType;
  enabled: boolean;
  command: string;
  url: string;
  configJson: string;
  timeout: string;
}>;

/**
 * Seed the form from the server being edited, or blank defaults for an add.
 */
export function initialMcpFormState(server?: McpServerSource): McpFormState {
  if (server === undefined) {
    return {
      name: '',
      type: 'local',
      enabled: true,
      command: '',
      url: '',
      configJson: '',
      timeout: '',
    };
  }
  return {
    name: server.name,
    type: server.type,
    enabled: server.enabled,
    command: server.type === 'local' ? formatMcpCommand(server.config.command ?? []) : '',
    url: server.type === 'remote' ? (server.config.url ?? '') : '',
    configJson: formatMcpRecord(
      server.type === 'local' ? server.config.environment : server.config.headers
    ),
    timeout: server.timeout === null ? '' : String(server.timeout),
  };
}

export type McpFormError =
  | 'name-required'
  | 'name-invalid'
  | 'name-conflict'
  | 'command-required'
  | 'command-too-long'
  | 'url-required'
  | 'url-invalid'
  | 'url-too-long'
  | 'timeout-invalid'
  | 'json-invalid'
  | 'record-too-large';

function parseTimeout(raw: string): number | undefined | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_MCP_TIMEOUT_MS || value > MAX_MCP_TIMEOUT_MS) {
    return null;
  }
  return value;
}

/**
 * Validate the form before a save. Returns the field at fault, or `null` when
 * valid. Mirrors the server's input schema so an invalid save never leaves the
 * device: the name pattern and length, a non-empty command for a local server
 * within the argument count/length bounds, a parseable URL within its length
 * bound and a non-empty JSON fragment for a remote one, an integer timeout, and
 * a `Record<string,string>` JSON fragment within the entry/key/value bounds
 * either way.
 *
 * `otherNames` are the profile's other servers, so a name the unique index on
 * `(profile_id, name)` would refuse fails here instead of on the wire. The
 * comparison is trimmed and case-sensitive, exactly like the index; the caller
 * leaves out the server being edited.
 */
export function validateMcpForm(
  state: McpFormState,
  otherNames: readonly string[] = []
): McpFormError | null {
  const name = state.name.trim();
  if (name.length === 0) {
    return 'name-required';
  }
  if (name.length > MAX_MCP_SERVER_NAME_LENGTH || !MCP_SERVER_NAME_PATTERN.test(name)) {
    return 'name-invalid';
  }
  if (otherNames.some(other => other === name)) {
    return 'name-conflict';
  }
  if (state.type === 'local') {
    const args = parseMcpCommand(state.command);
    if (args.length === 0) {
      return 'command-required';
    }
    if (
      args.length > MAX_MCP_COMMAND_ARGS ||
      args.some(argument => argument.length > MAX_MCP_COMMAND_ARG_LENGTH)
    ) {
      return 'command-too-long';
    }
  } else {
    const urlError = validateMcpUrl(state.url);
    if (urlError !== null) {
      return urlError;
    }
  }
  if (parseTimeout(state.timeout) === null) {
    return 'timeout-invalid';
  }
  const record = parseMcpRecord(state.configJson);
  if (!record.ok) {
    return 'json-invalid';
  }
  if (record.value !== undefined) {
    const entries = Object.entries(record.value);
    if (
      entries.length > MAX_MCP_ENV_OR_HEADERS ||
      entries.some(
        ([key, value]) =>
          key.length > MAX_MCP_ENV_OR_HEADER_KEY_LENGTH ||
          value.length > MAX_MCP_ENV_OR_HEADER_VALUE_LENGTH
      )
    ) {
      return 'record-too-large';
    }
  }
  return null;
}

/** The payload the MCP mutations send; mirrors the server's server input. */
export type McpServerPayload = McpServerInput;

/**
 * Build the mutation payload from a validated form. Only call after
 * `validateMcpForm` returns `null`.
 */
export function buildMcpServerPayload(state: McpFormState): McpServerPayload {
  const name = state.name.trim();
  const timeout = parseTimeout(state.timeout);
  const record = parseMcpRecord(state.configJson);
  const values = record.ok ? record.value : undefined;
  if (state.type === 'local') {
    return {
      type: 'local',
      name,
      enabled: state.enabled,
      ...(timeout == null ? {} : { timeout }),
      config: {
        command: parseMcpCommand(state.command),
        ...(values === undefined ? {} : { environment: values }),
      },
    };
  }
  return {
    type: 'remote',
    name,
    enabled: state.enabled,
    ...(timeout == null ? {} : { timeout }),
    config: {
      url: state.url.trim(),
      ...(values === undefined ? {} : { headers: values }),
    },
  };
}
