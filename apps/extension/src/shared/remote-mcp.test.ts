/* eslint-disable unicorn/no-useless-undefined -- Explicit undefined keys verify that schemas omit them from output without mutating input. */
import { describe, expect, it } from 'vitest';
import { authSchema, oauthStateSchema, serverRecordSchema } from './remote-mcp';

const sampleValue = 'sample-value';

describe('remote MCP schema normalization', () => {
  it('omits an undefined optional auth field without mutating the parsed input', () => {
    const input = { extra: true, token: undefined, type: 'bearer' as const };

    const parsed = authSchema.parse(input);

    expect(parsed).toStrictEqual({ type: 'bearer' });
    expect(parsed).not.toHaveProperty('token');
    expect(input).toHaveProperty('token', undefined);
  });

  it('omits an undefined optional header field without mutating the parsed input', () => {
    const input = { headerName: 'X-Custom', headerValue: undefined, type: 'header' as const };

    const parsed = authSchema.parse(input);

    expect(parsed).toStrictEqual({ headerName: 'X-Custom', type: 'header' });
    expect(parsed).not.toHaveProperty('headerValue');
    expect(input).toHaveProperty('headerValue', undefined);
  });

  it('keeps present auth fields and normalizes the remaining variants', () => {
    expect(authSchema.parse({ token: sampleValue, type: 'bearer' })).toStrictEqual({
      token: sampleValue,
      type: 'bearer',
    });
    expect(
      authSchema.parse({
        headerName: 'X-Custom',
        headerValue: sampleValue,
        type: 'header',
      })
    ).toStrictEqual({
      headerName: 'X-Custom',
      headerValue: sampleValue,
      type: 'header',
    });
    expect(authSchema.parse({ type: 'none' })).toStrictEqual({ type: 'none' });
  });

  it('normalizes oauth state and degrades malformed oauth payloads', () => {
    const validOauth = {
      clientInformation: { client_id: sampleValue },
      codeVerifier: sampleValue,
      tokens: { access_token: sampleValue, token_type: 'bearer' },
    };

    expect(authSchema.parse({ oauth: validOauth, type: 'oauth' })).toStrictEqual({
      oauth: validOauth,
      type: 'oauth',
    });
    expect(
      authSchema.parse({ oauth: { tokens: { token_type: 'bearer' } }, type: 'oauth' })
    ).toStrictEqual({ type: 'oauth' });
    expect(authSchema.parse({ oauth: undefined, type: 'oauth' })).toStrictEqual({ type: 'oauth' });
  });

  it('omits undefined oauth state fields without mutating the parsed input', () => {
    const input = {
      clientInformation: undefined,
      codeVerifier: sampleValue,
      tokens: undefined,
    };

    const parsed = oauthStateSchema.parse(input);

    expect(parsed).toStrictEqual({ codeVerifier: sampleValue });
    expect(parsed).not.toHaveProperty('clientInformation');
    expect(parsed).not.toHaveProperty('tokens');
    expect(input).toHaveProperty('clientInformation', undefined);
    expect(input).toHaveProperty('tokens', undefined);
  });

  it('omits undefined optional server fields without mutating the parsed input', () => {
    const input = {
      allowInSafeMode: false,
      auth: { type: 'none' as const },
      displayName: 'Remote MCP',
      enabled: true,
      id: 'server-1',
      lastConnectedAt: undefined,
      lastError: undefined,
      slug: 'remote-mcp',
      status: 'connected' as const,
      url: 'https://remote.example/mcp',
    };

    const parsed = serverRecordSchema.parse(input);

    expect(parsed).not.toHaveProperty('lastConnectedAt');
    expect(parsed).not.toHaveProperty('lastError');
    expect(input).toHaveProperty('lastConnectedAt', undefined);
    expect(input).toHaveProperty('lastError', undefined);
  });
});
