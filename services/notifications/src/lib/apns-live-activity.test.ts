import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildLiveActivityApnsRequest,
  clearApnsAuthCache,
  sendLiveActivityApns,
  signApnsJwt,
  type ApnsCredentials,
} from './apns-live-activity';

const TEAM_ID = 'TEAM123456';
const KEY_ID = 'KEY123456';
const TOPIC = 'com.kilocode.kiloapp';
const START_ALERT = { title: 'Kilo', body: 'Active agents have an update' };

function testToken(label: string): string {
  return Array.from(label, char => char.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(32, '0');
}

async function generateTestPrivateKeyPem(): Promise<string> {
  const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const der = (await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)) as ArrayBuffer;
  const bytes = new Uint8Array(der);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const b64 = btoa(binary);
  return `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
}

describe('buildLiveActivityApnsRequest', () => {
  it('builds the Live Activity push URL, headers, and aps payload', () => {
    const request = buildLiveActivityApnsRequest({
      token: testToken('device-token-1'),
      event: 'update',
      contentState: { revision: 7, running: 1 },
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem: 'pem', topic: TOPIC },
      authorizationJwt: 'header.payload.sig',
      timestampSeconds: 1_750_000_000,
    });

    expect(request.url).toBe(`https://api.push.apple.com/3/device/${testToken('device-token-1')}`);
    expect(request.headers).toMatchObject({
      authorization: 'bearer header.payload.sig',
      'apns-topic': 'com.kilocode.kiloapp.push-type.liveactivity',
      'apns-push-type': 'liveactivity',
      'apns-priority': '10',
      'apns-expiration': '0',
      'content-type': 'application/json',
    });

    const body = JSON.parse(request.body) as {
      aps: {
        timestamp: number;
        event: string;
        'content-state': Record<string, unknown>;
        'attributes-type'?: string;
        attributes?: Record<string, unknown>;
        alert?: { title: string; body: string };
      };
    };
    expect(body.aps.timestamp).toBe(1_750_000_000);
    expect(body.aps.event).toBe('update');
    expect(body.aps['content-state']).toEqual({ revision: 7, running: 1 });
    expect(body.aps['attributes-type']).toBeUndefined();
    expect(body.aps.attributes).toBeUndefined();
    expect(body.aps.alert).toBeUndefined();
  });

  it('adds attributes-type, attributes, and the required alert to a push-to-start payload', () => {
    const request = buildLiveActivityApnsRequest({
      token: testToken('device-token-1'),
      event: 'start',
      startAlert: START_ALERT,
      contentState: { name: 'ActiveAgentsLiveActivity', props: '{"running":1}' },
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem: 'pem', topic: TOPIC },
      authorizationJwt: 'header.payload.sig',
      timestampSeconds: 1_750_000_000,
    });

    const body = JSON.parse(request.body) as {
      aps: {
        timestamp: number;
        event: string;
        'content-state': Record<string, unknown>;
        'attributes-type'?: string;
        attributes?: Record<string, unknown>;
        alert?: { title: string; body: string };
      };
    };
    expect(body.aps.event).toBe('start');
    expect(body.aps['attributes-type']).toBe('LiveActivityAttributes');
    expect(body.aps.attributes).toEqual({});
    // Apple rejects a push-to-start payload that carries no alert.
    expect(body.aps.alert).toEqual(START_ALERT);
    expect(body.aps['content-state']).toEqual({
      name: 'ActiveAgentsLiveActivity',
      props: '{"running":1}',
    });
  });

  it('carries the requested priority and the relevance score', () => {
    const request = buildLiveActivityApnsRequest({
      token: testToken('device-token-1'),
      event: 'update',
      contentState: { name: 'SessionLiveActivity', props: '{}' },
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem: 'pem', topic: TOPIC },
      authorizationJwt: 'header.payload.sig',
      timestampSeconds: 1_750_000_000,
      priority: 5,
      relevanceScore: 60,
    });

    expect(request.headers['apns-priority']).toBe('5');
    expect(JSON.parse(request.body)).toMatchObject({ aps: { 'relevance-score': 60 } });
  });
});

describe('sendLiveActivityApns session card options', () => {
  it('uses the caller dismissal date on an end and rejects a start without an alert', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const requests: { url: string; body: unknown }[] = [];
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
      return new Response(null, { status: 200 });
    });

    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [
        { token: testToken('card-token'), event: 'end' },
        { token: testToken('start-token'), event: 'start' },
      ],
      contentState: { name: 'SessionLiveActivity', props: '{}' },
      nowSeconds: 1_750_000_000,
      dismissalDateSeconds: 1_750_000_900,
      relevanceScore: 20,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(result).toEqual({ attempted: 2, ok: 1, failed: 1 });
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toMatchObject({
      aps: { event: 'end', 'dismissal-date': 1_750_000_900, 'relevance-score': 20 },
    });
  });
});

describe('APNs terminal contract', () => {
  it('encodes final content and a native dismissal date without start attributes', () => {
    const request = buildLiveActivityApnsRequest({
      token: testToken('ending-activity'),
      event: 'end',
      contentState: { name: 'ActiveAgentsLiveActivity', props: '{"status":"empty","running":0}' },
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem: 'pem', topic: TOPIC },
      authorizationJwt: 'header.payload.sig',
      timestampSeconds: 1_750_000_000,
      dismissalDateSeconds: 1_750_000_108,
    });
    expect(JSON.parse(request.body)).toEqual({
      aps: {
        timestamp: 1_750_000_000,
        event: 'end',
        'dismissal-date': 1_750_000_108,
        'content-state': {
          name: 'ActiveAgentsLiveActivity',
          props: '{"status":"empty","running":0}',
        },
      },
    });
  });

  it('anchors the terminal window at the send boundary without changing snapshot order', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_750_000_000_000);
    const bodies: unknown[] = [];
    try {
      await sendLiveActivityApns({
        credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
        tokens: [{ token: testToken('ending-activity'), event: 'end' }],
        contentState: { running: 0 },
        startAlert: START_ALERT,
        nowSeconds: 1_750_000_000,
        timestampSeconds: 1_750_000_001,
        isCurrent: async () => true,
        beforeEnd: async () => {
          clock.mockReturnValue(1_750_000_100_000);
          return true;
        },
        fetchFn: async (_url, init) => {
          if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
          bodies.push(JSON.parse(init.body));
          return new Response(null, { status: 200 });
        },
      });
      expect(bodies).toEqual([
        {
          aps: {
            event: 'end',
            timestamp: 1_750_000_001,
            'dismissal-date': 1_750_000_108,
            'content-state': { running: 0 },
          },
        },
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('signApnsJwt', () => {
  it('signs a JWT whose header carries alg/kid and claims carry iss/iat', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const credentials: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    };

    const jwt = await signApnsJwt(credentials, 1_750_000_000);

    const [headerPart, claimsPart, signaturePart] = jwt.split('.');
    expect(headerPart).toBeDefined();
    expect(claimsPart).toBeDefined();
    expect(signaturePart).toBeDefined();
    expect(signaturePart).not.toBe('');

    const decode = (part: string): Record<string, unknown> =>
      JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));

    expect(decode(headerPart)).toEqual({ alg: 'ES256', kid: KEY_ID });
    expect(decode(claimsPart)).toEqual({ iss: TEAM_ID, iat: 1_750_000_000 });
  });
});

describe('APNs auth caching', () => {
  beforeEach(() => {
    clearApnsAuthCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearApnsAuthCache();
  });

  it('reuses the imported key and signed provider token across repeated sends', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    const signSpy = vi.spyOn(crypto.subtle, 'sign');
    const credentials: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    };
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));

    for (let i = 0; i < 3; i += 1) {
      const result = await sendLiveActivityApns({
        credentials,
        tokens: [{ token: testToken('topic'), event: 'update' }],
        contentState: { revision: i },
        nowSeconds: 1_750_000_000 + i,
        fetchFn,
      });
      expect(result).toEqual({ attempted: 1, ok: 1, failed: 0 });
    }

    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(signSpy).toHaveBeenCalledTimes(1);
  });

  it('re-signs an expired token with the cached key without re-importing it', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    const signSpy = vi.spyOn(crypto.subtle, 'sign');
    const credentials: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    };

    const first = await signApnsJwt(credentials, 1_750_000_000);
    const second = await signApnsJwt(credentials, 1_750_000_000 + 45 * 60);

    expect(second).not.toBe(first);
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(signSpy).toHaveBeenCalledTimes(2);
  });

  it('re-imports the key after its TTL expires', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    const credentials: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    };

    await signApnsJwt(credentials, 1_750_000_000);
    await signApnsJwt(credentials, 1_750_000_000 + 55 * 60);

    expect(importSpy).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a token after credential rotation', async () => {
    const firstPem = await generateTestPrivateKeyPem();
    const secondPem = await generateTestPrivateKeyPem();
    const base: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem: firstPem,
      topic: TOPIC,
    };

    const first = await signApnsJwt(base, 1_750_000_000);
    const rotatedKeyId = await signApnsJwt({ ...base, keyId: `${KEY_ID}9` }, 1_750_000_001);
    const rotatedTeamId = await signApnsJwt({ ...base, teamId: `${TEAM_ID}9` }, 1_750_000_002);
    const rotatedPem = await signApnsJwt({ ...base, privateKeyPem: secondPem }, 1_750_000_003);

    expect(rotatedKeyId).not.toBe(first);
    expect(rotatedTeamId).not.toBe(first);
    expect(rotatedPem).not.toBe(first);
  });

  it('mints a fresh token when asked for an earlier issuance time', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const credentials: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    };

    const first = await signApnsJwt(credentials, 1_750_000_100);
    const earlier = await signApnsJwt(credentials, 1_750_000_000);

    expect(earlier).not.toBe(first);
    expect(JSON.parse(atob(earlier.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))).toEqual({
      iss: TEAM_ID,
      iat: 1_750_000_000,
    });
  });

  it('bounds both caches and evicts the oldest entries', async () => {
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    const distinctPems: string[] = [];
    for (let i = 0; i < 17; i += 1) distinctPems.push(await generateTestPrivateKeyPem());
    const credentials = (privateKeyPem: string): ApnsCredentials => ({
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    });

    for (let i = 0; i < 17; i += 1) {
      await signApnsJwt(credentials(distinctPems[i]), 1_750_000_000 + i);
    }
    // The first entry was evicted; the last entry is still cached.
    await signApnsJwt(credentials(distinctPems[16]), 1_750_000_020);
    expect(importSpy).toHaveBeenCalledTimes(17);

    // Re-inserting the evicted key now evicts the next oldest.
    await signApnsJwt(credentials(distinctPems[0]), 1_750_000_021);
    expect(importSpy).toHaveBeenCalledTimes(18);
  });

  it('does not cache a rejected key import', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const importSpy = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValue(new Error('invalid key'));
    const credentials: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    };

    await expect(signApnsJwt(credentials, 1_750_000_000)).rejects.toThrow('invalid key');
    await expect(signApnsJwt(credentials, 1_750_000_001)).rejects.toThrow('invalid key');
    expect(importSpy).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached tokens and keys via clearApnsAuthCache', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    const signSpy = vi.spyOn(crypto.subtle, 'sign');
    const credentials: ApnsCredentials = {
      teamId: TEAM_ID,
      keyId: KEY_ID,
      privateKeyPem,
      topic: TOPIC,
    };

    const first = await signApnsJwt(credentials, 1_750_000_000);
    clearApnsAuthCache();
    const second = await signApnsJwt(credentials, 1_750_000_001);

    expect(second).not.toBe(first);
    expect(importSpy).toHaveBeenCalledTimes(2);
    expect(signSpy).toHaveBeenCalledTimes(2);
  });
});

describe('APNs device token validation', () => {
  it.each([
    ['path traversal', `../device/${testToken('valid-token')}`],
    ['query string', `${testToken('valid-token')}?x=1`],
    ['fragment', `${testToken('valid-token')}#x`],
    ['percent-encoded byte', `${testToken('valid-token')}%2e%2e`],
    ['whitespace', ` ${testToken('valid-token')}`],
    ['uppercase hex', testToken('valid-token').toUpperCase()],
    ['too short', 'ab'.repeat(15)],
  ])('rejects %s without echoing the token', (_label, token) => {
    let message = '';
    try {
      buildLiveActivityApnsRequest({
        token,
        event: 'update',
        contentState: {},
        credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem: 'pem', topic: TOPIC },
        authorizationJwt: 'header.payload.sig',
        timestampSeconds: 1_750_000_000,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('Invalid APNs device token');
    expect(message).not.toContain(token);
  });

  it('rejects an invalid token before beforeEnd or fetch while delivering valid siblings', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const beforeEnd = vi.fn(async () => true);
    const onEnded = vi.fn(async () => undefined);
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const invalid = `../device/${testToken('valid-token')}`;
    const valid = testToken('sibling-token');

    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [
        { token: invalid, event: 'end' },
        { token: valid, event: 'update' },
      ],
      contentState: { running: 1 },
      nowSeconds: 1_750_000_000,
      beforeEnd,
      onEnded,
      fetchFn,
    });

    expect(result).toEqual({ attempted: 2, ok: 1, failed: 1 });
    expect(beforeEnd).not.toHaveBeenCalled();
    expect(onEnded).toHaveBeenCalledExactlyOnceWith(invalid);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[0]).toBe(`https://api.push.apple.com/3/device/${valid}`);
  });
  it('sends a legacy uppercase token in its canonical lowercase form', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const token = testToken('uppercase-token');

    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [{ token: token.toUpperCase(), event: 'update' }],
      contentState: { running: 1 },
      nowSeconds: 1_750_000_000,
      fetchFn,
    });

    expect(result).toEqual({ attempted: 1, ok: 1, failed: 0 });
    expect(fetchFn.mock.calls[0]?.[0]).toBe(`https://api.push.apple.com/3/device/${token}`);
  });
});

describe('sendLiveActivityApns', () => {
  it('POSTs one Live Activity push per token and counts successes', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const fetchFn = vi.fn<typeof fetch>(async () => new Response('', { status: 200 }));

    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [
        { token: testToken('token-a'), event: 'start' },
        { token: testToken('token-b'), event: 'update' },
      ],
      contentState: { revision: 1, running: 1 },
      startAlert: START_ALERT,
      nowSeconds: 1_750_000_000,
      fetchFn,
    });

    expect(result).toEqual({ attempted: 2, ok: 2, failed: 0 });
    expect(fetchFn).toHaveBeenCalledTimes(2);

    const firstUrl = fetchFn.mock.calls[0]?.[0] as string;
    const firstInit = fetchFn.mock.calls[0]?.[1] as {
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(firstUrl).toBe(`https://api.push.apple.com/3/device/${testToken('token-a')}`);
    expect(firstInit.method).toBe('POST');
    expect(firstInit.headers['apns-push-type']).toBe('liveactivity');
    expect(firstInit.headers.authorization).toMatch(/^bearer /);
    const body = JSON.parse(firstInit.body) as {
      aps: { event: string; 'content-state': Record<string, unknown> };
    };
    expect(body.aps.event).toBe('start');
    expect(body.aps['content-state']).toEqual({ revision: 1, running: 1 });
  });

  it('keeps the snapshot timestamp when signing occurs after a delayed read', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const requests: Array<{ timestamp: number; issuedAt: number }> = [];
    await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [{ token: testToken('token-delayed'), event: 'update' }],
      contentState: { running: 1 },
      startAlert: START_ALERT,
      nowSeconds: 1_750_000_100,
      timestampSeconds: 1_750_000_000,
      fetchFn: async (_url, init) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON body');
        const body = JSON.parse(init.body) as { aps: { timestamp: number } };
        const authorization = new Headers(init.headers).get('authorization');
        if (!authorization) throw new Error('Missing provider token');
        const claimsPart = authorization.split('.')[1];
        const claims = JSON.parse(atob(claimsPart.replace(/-/g, '+').replace(/_/g, '/'))) as {
          iat: number;
        };
        requests.push({ timestamp: body.aps.timestamp, issuedAt: claims.iat });
        return new Response(null, { status: 200 });
      },
    });
    expect(requests).toEqual([{ timestamp: 1_750_000_000, issuedAt: 1_750_000_100 }]);
  });

  it('checks each token after signing and excludes superseded sends from the result', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const secondCheck = Promise.withResolvers<boolean>();
    let first = true;
    const delivered: string[] = [];

    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [
        { token: testToken('token-current'), event: 'start' },
        { token: testToken('token-superseded'), event: 'start' },
      ],
      contentState: { running: 1 },
      startAlert: START_ALERT,
      nowSeconds: 1_750_000_000,
      isCurrent: async () => {
        if (!first) return secondCheck.promise;
        first = false;
        return true;
      },
      fetchFn: async url => {
        if (typeof url !== 'string') throw new Error('Expected a string URL');
        delivered.push(url);
        secondCheck.resolve(false);
        return new Response(null, { status: 200 });
      },
    });

    expect(delivered).toEqual([
      `https://api.push.apple.com/3/device/${testToken('token-current')}`,
    ]);
    expect(result).toEqual({ attempted: 1, ok: 1, failed: 0 });
  });

  it('skips an end when the durable intent loses its generation before the request', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const delivered: string[] = [];
    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [{ token: testToken('ending-activity'), event: 'end' }],
      contentState: { running: 0 },
      startAlert: START_ALERT,
      nowSeconds: 1_750_000_000,
      isCurrent: async () => true,
      beforeEnd: async () => false,
      fetchFn: async url => {
        if (typeof url !== 'string') throw new Error('Expected a string URL');
        delivered.push(url);
        return new Response(null, { status: 200 });
      },
    });
    expect(delivered).toEqual([]);
    expect(result).toEqual({ attempted: 0, ok: 0, failed: 0 });
  });

  it('counts rejected pushes as failures', async () => {
    const privateKeyPem = await generateTestPrivateKeyPem();
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockResolvedValueOnce(new Response('', { status: 400 }));

    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem, topic: TOPIC },
      tokens: [
        { token: testToken('token-ok'), event: 'start' },
        { token: testToken('token-bad'), event: 'update' },
      ],
      contentState: { revision: 2, running: 0 },
      startAlert: START_ALERT,
      nowSeconds: 1_750_000_000,
      fetchFn,
    });

    expect(result).toEqual({ attempted: 2, ok: 1, failed: 1 });
  });

  it('returns a zero result without signing or fetching when there are no tokens', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const result = await sendLiveActivityApns({
      credentials: { teamId: TEAM_ID, keyId: KEY_ID, privateKeyPem: 'not-a-key', topic: TOPIC },
      tokens: [],
      contentState: { revision: 3, running: 0 },
      startAlert: START_ALERT,
      nowSeconds: 1_750_000_000,
      fetchFn,
    });

    expect(result).toEqual({ attempted: 0, ok: 0, failed: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
