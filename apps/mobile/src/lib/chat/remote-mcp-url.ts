import {
  normalizeRemoteMcpUrl,
  RemoteMcpUrlError,
  type RemoteMcpUrlProblem,
  sameRemoteMcpEndpoint,
} from '@kilocode/app-shared/utils';

export {
  normalizeRemoteMcpUrl,
  RemoteMcpUrlError,
  sameRemoteMcpEndpoint,
  type RemoteMcpUrlProblem,
};

/**
 * The copy key each URL refusal is said with, one key per problem. The form and
 * the toast both read this map, so the sentence under the field is the sentence
 * the toast shows. `fieldUrlInvalid` is only for a value that does not parse;
 * a URL the policy refuses for another reason says why.
 */
export const REMOTE_MCP_URL_ERROR_KEYS = {
  invalidUrl: 'modelChat.mcp.fieldUrlInvalid',
  credentials: 'modelChat.mcp.fieldUrlCredentials',
  fragment: 'modelChat.mcp.fieldUrlFragment',
  insecureEndpoint: 'modelChat.mcp.fieldUrlInsecure',
} as const satisfies Record<RemoteMcpUrlProblem, string>;
