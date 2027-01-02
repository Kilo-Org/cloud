import { sandboxScopes, type SandboxV1Scope } from './types.js';

export type Endpoint = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  scopes: readonly [SandboxV1Scope, ...SandboxV1Scope[]];
  idempotency?: true;
};

const { read, use, config } = sandboxScopes;
const passive = [read, use] as const;
const discovery = [read, use, config] as const;
const get = <const Path extends string, const Scopes extends Endpoint['scopes'] = typeof passive>(
  path: Path,
  scopes: Scopes = passive as unknown as Scopes
): { method: 'GET'; path: Path; scopes: Scopes } => ({
  method: 'GET',
  path,
  scopes,
});
const write = <
  const Method extends Exclude<Endpoint['method'], 'GET'>,
  const Path extends string,
  const Scope extends SandboxV1Scope = typeof use,
>(
  method: Method,
  path: Path,
  scope: Scope = use as unknown as Scope
): { method: Method; path: Path; scopes: [Scope] } => ({ method, path, scopes: [scope] });
const create = <const Path extends string, const Scope extends SandboxV1Scope = typeof use>(
  path: Path,
  scope: Scope = use as unknown as Scope
): { method: 'POST'; path: Path; scopes: [Scope]; idempotency: true } => ({
  ...write('POST', path, scope),
  idempotency: true,
});

const sandbox = '/v1/sandboxes/:sandboxId';
const process = `${sandbox}/processes/:pid`;
const chat = '/v1/chats/:chatId';
const turn = `${chat}/turns/:messageId`;
const interaction = `${chat}/interactions/:interactionId`;
const env = '/v1/environments/:environmentId';
const builds = `${env}/builds`;
const profile = '/v1/profiles/:profileId';

export const routes = {
  me: get('/v1/me', discovery),
  options: get('/v1/sandboxes/options'),
  sandboxes: get('/v1/sandboxes'),
  sandboxPreflight: write('POST', '/v1/sandboxes/preflight'),
  sandboxCreate: create('/v1/sandboxes'),
  sandbox: get(sandbox),
  sandboxUpdate: write('PATCH', sandbox),
  sandboxDelete: write('DELETE', sandbox),
  start: write('POST', `${sandbox}/start`),
  stop: create(`${sandbox}/stop`),
  preview: write('POST', `${sandbox}/previews`),
  changes: get(`${sandbox}/changes`),
  changeFile: get(`${sandbox}/changes/file`, [use]),
  audit: get(`${sandbox}/audit`),
  fileRead: get(`${sandbox}/files`, [use]),
  fileWrite: write('PUT', `${sandbox}/files`),
  fileRemove: write('DELETE', `${sandbox}/files`),
  fileList: get(`${sandbox}/files/list`, [use]),
  processes: get(`${sandbox}/processes`, [use]),
  processCreate: create(`${sandbox}/processes`),
  process: get(process, [use]),
  processOutput: get(`${process}/output`, [use]),
  processSignal: write('POST', `${process}/signal`),
  exec: create(`${sandbox}/exec`),
  terminalCreate: create(`${sandbox}/terminals`),
  terminalConnect: get(`${sandbox}/terminals/:terminalId/connect`, [use]),
  terminalDelete: write('DELETE', `${sandbox}/terminals/:terminalId`),
  sandboxChats: get(`${sandbox}/chats`),
  chatCreate: create(`${sandbox}/chats`),
  chats: get('/v1/chats'),
  chat: get(chat),
  chatDelete: { ...write('DELETE', chat), idempotency: true as const },
  send: create(`${chat}/messages`),
  turn: get(turn),
  digest: get(`${turn}/digest`),
  tool: get(`${chat}/tools/:ref`, [use]),
  events: get(`${chat}/events`),
  interrupt: write('POST', `${chat}/interrupt`),
  chatStop: write('POST', `${chat}/stop`),
  interactions: get(`${chat}/interactions`),
  interactionReply: write('POST', `${interaction}/reply`),
  interactionReject: write('POST', `${interaction}/reject`),
  environments: get('/v1/environments', discovery),
  environment: get(env, discovery),
  environmentCreate: create('/v1/environments', config),
  environmentUpdate: write('PATCH', env, config),
  environmentDelete: write('DELETE', env, config),
  build: create(builds, config),
  buildStatus: get(`${builds}/current`, discovery),
  buildById: get(`${builds}/:buildId`, discovery),
  buildLogs: get(`${builds}/:buildId/logs`, [config]),
  cancelBuild: write('POST', `${builds}/:buildId/cancel`, config),
  profiles: get('/v1/profiles', discovery),
  profile: get(profile, discovery),
  profileCreate: create('/v1/profiles', config),
  profileUpdate: write('PATCH', profile, config),
  profileDelete: write('DELETE', profile, config),
};

export type Query = Record<string, string | number | undefined>;

export function endpointUrl(
  origin: string,
  route: Endpoint,
  params: Record<string, string> = {},
  query: Query = {}
): URL {
  const path = route.path.replace(/:(\w+)/g, (_, name: string) => {
    const value = params[name];
    if (!value || value === '.' || value === '..') throw new TypeError(`Invalid ${name}`);
    return encodeURIComponent(value);
  });
  const url = new URL(origin + path);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}
