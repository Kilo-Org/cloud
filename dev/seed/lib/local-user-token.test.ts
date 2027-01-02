import assert from 'node:assert/strict';
import {
  createHash,
  createPublicKey,
  verify as verifySignature,
  type JsonWebKey,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { z } from 'zod';

import {
  LOCAL_UTS_SCOPES,
  isSyntheticLocalEmail,
  localUtsAccessToken,
  type LocalUtsAccessToken,
  type LocalUtsAccount,
  type LocalUtsTokenOptions,
} from './local-user-token';

const ACCOUNT: LocalUtsAccount = { userId: 'user-local-1', email: 'seed@example.com' };
const HANDOFF_KEY = 'local-handoff-key';
const WEB_IDENTITY = 'A'.repeat(43);
const STS_SERVICE_TOKEN = 'sts-service-token';
const WRITE = 'session-ingest:sessions.write';
const READ = 'session-ingest:sessions.read';

const DpopHeaderSchema = z.looseObject({
  typ: z.string(),
  alg: z.string(),
  jwk: z.record(z.string(), z.unknown()),
});
const DpopPayloadSchema = z.looseObject({ htm: z.string(), htu: z.string() });

type Capture = {
  path: string;
  search: string;
  method: string;
  headers: IncomingMessage['headers'];
  body: string;
};

type StandIn = {
  url: string;
  captures: Capture[];
  issuedTokens: string[];
  authorizeErrors: string[];
  close(): Promise<void>;
};

async function startStandIn(
  options: { importFailures?: number; refreshFailures?: number } = {}
): Promise<StandIn> {
  const captures: Capture[] = [];
  const issuedTokens: string[] = [];
  const authorizeErrors: string[] = [];
  let importFailures = options.importFailures ?? 0;
  let refreshFailures = options.refreshFailures ?? 0;
  let issuedScope = WRITE;
  let codeChallenge = '';

  const server: Server = createServer(async (request, response) => {
    const body = await readBody(request);
    const url = new URL(request.url ?? '/', 'http://stand-in');
    captures.push({
      path: url.pathname,
      search: url.search,
      method: request.method ?? '',
      headers: request.headers,
      body,
    });

    if (url.pathname === '/v1/token') {
      assert.equal(request.headers.authorization, `Bearer web.${WEB_IDENTITY}`);
      assert.deepEqual(JSON.parse(body), {
        tokens: [{ audience: 'uts', scope: 'uts:accounts.import' }],
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ tokens: [{ status: 'issued', token: STS_SERVICE_TOKEN }] }));
      return;
    }

    if (url.pathname === '/internal/accounts/import') {
      assert.equal(request.headers.authorization, `Bearer ${STS_SERVICE_TOKEN}`);
      if (importFailures > 0) {
        importFailures -= 1;
        response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
        response.end(JSON.stringify({ outcome: 'unavailable' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ outcome: 'imported', account_id: ACCOUNT.userId }));
      return;
    }

    if (url.pathname === '/authorize') {
      const error = authorizeErrors.shift();
      const redirect = url.searchParams.get('redirect_uri') ?? '';
      const location = new URL(redirect);
      if (error === undefined) {
        issuedScope = url.searchParams.get('scope') ?? WRITE;
        codeChallenge = url.searchParams.get('code_challenge') ?? '';
        location.searchParams.set('code', 'stand-in-code');
        location.searchParams.set('state', url.searchParams.get('state') ?? '');
        location.searchParams.set('iss', 'http://127.0.0.1');
      } else {
        location.searchParams.set('error', error);
        location.searchParams.set('state', url.searchParams.get('state') ?? '');
      }
      response.writeHead(302, { location: location.toString() });
      response.end();
      return;
    }

    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      const verifier = form.get('code_verifier');
      if (form.get('grant_type') === 'refresh_token' && refreshFailures > 0) {
        refreshFailures -= 1;
        response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
        response.end(JSON.stringify({ error: 'temporarily_unavailable' }));
        return;
      }
      if (form.get('grant_type') === 'authorization_code' && verifier !== null) {
        assert.equal(
          createHash('sha256').update(verifier).digest('base64url'),
          codeChallenge,
          'the code_verifier must hash to the authorization code_challenge'
        );
      }
      const scope = form.get('scope') ?? issuedScope;
      const audience = scope.startsWith('session-sync:') ? 'session-sync' : 'session-ingest';
      const token = standInToken({
        sub: ACCOUNT.userId,
        audience,
        scope,
        jti: `stand-in-token-${issuedTokens.length + 1}`,
        exp: Math.floor(Date.now() / 1000) + 600,
      });
      issuedTokens.push(token);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          access_token: token,
          token_type: 'Bearer',
          expires_in: 600,
          scope,
          issued_tokens: [
            {
              access_token: token,
              token_type: 'Bearer',
              expires_in: 600,
              audience,
              scope,
            },
          ],
          refresh_token: 'stand-in-refresh-token',
          refresh_token_expires_in: 3600,
        })
      );
      return;
    }

    response.writeHead(404);
    response.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stand-in did not bind');
  return {
    url: `http://127.0.0.1:${address.port}`,
    captures,
    issuedTokens,
    authorizeErrors,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(error => (error === undefined ? resolve() : reject(error)))
      ),
  };
}

function standInToken(input: {
  sub: string;
  audience: string;
  scope: string;
  jti: string;
  exp: number;
}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: input.sub,
      aud: input.audience,
      scope: input.scope,
      jti: input.jti,
      iat: input.exp - 600,
      exp: input.exp,
    })
  ).toString('base64url');
  return `${header}.${payload}.c3RhbmQtaW4tc2ln`;
}

function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

type Worktree = { root: string; keyFile: string; identityFile: string; grantDir: string };

function worktree(): Worktree {
  const root = mkdtempSync(join(tmpdir(), 'local-user-token-'));
  const keyFile = join(root, 'handoff');
  writeFileSync(keyFile, HANDOFF_KEY, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  const identityFile = join(root, 'web.identity');
  writeFileSync(identityFile, WEB_IDENTITY, { mode: 0o600 });
  chmodSync(identityFile, 0o600);
  return { root, keyFile, identityFile, grantDir: join(root, 'grants') };
}

function optionsFor(
  standIn: StandIn,
  paths: Worktree,
  cache?: Map<string, LocalUtsAccessToken>
): LocalUtsTokenOptions {
  const base = {
    issuer: standIn.url,
    stsOrigin: standIn.url,
    tokenFile: paths.keyFile,
    identityFile: paths.identityFile,
    grantDir: paths.grantDir,
    verifyAccount: async (account: LocalUtsAccount) => account,
  };
  return cache === undefined ? base : { ...base, cache };
}

function verifyDpop(proof: string | undefined, expectedHtu: string): Record<string, unknown> {
  assert.ok(proof, 'the token request must carry a DPoP proof');
  const [headerPart, payloadPart, signaturePart] = proof.split('.');
  assert.ok(headerPart && payloadPart && signaturePart, 'the DPoP proof must be a compact JWS');
  const header = DpopHeaderSchema.parse(
    JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'))
  );
  const payload = DpopPayloadSchema.parse(
    JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'))
  );
  assert.equal(header.typ, 'dpop+jwt');
  assert.equal(header.alg, 'EdDSA');
  assert.equal(payload.htm, 'POST');
  assert.equal(payload.htu, expectedHtu);
  assert.equal(
    verifySignature(
      null,
      Buffer.from(`${headerPart}.${payloadPart}`, 'utf8'),
      createPublicKey({ key: header.jwk as JsonWebKey, format: 'jwk' }),
      Buffer.from(signaturePart, 'base64url')
    ),
    true
  );
  return header.jwk;
}

void test('seed requests follow the current session offset after import', async t => {
  const paths = worktree();
  const original = process.env.KILO_PORT_OFFSET;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    requests.push(url.href);
    if (url.pathname === '/v1/token') {
      return Response.json({ tokens: [{ status: 'issued', token: STS_SERVICE_TOKEN }] });
    }
    return new Response(null, { status: 403 });
  });
  try {
    for (const offset of ['0', '700']) {
      process.env.KILO_PORT_OFFSET = offset;
      await assert.rejects(
        localUtsAccessToken(
          { account: ACCOUNT, scope: WRITE },
          {
            identityFile: paths.identityFile,
            grantDir: paths.grantDir,
            verifyAccount: async account => account,
          }
        ),
        /UTS account import answered 403/
      );
    }
    assert.deepEqual(requests, [
      'http://localhost:8825/v1/token',
      'http://localhost:8800/internal/accounts/import',
      'http://localhost:9525/v1/token',
      'http://localhost:9500/internal/accounts/import',
    ]);
  } finally {
    if (original === undefined) delete process.env.KILO_PORT_OFFSET;
    else process.env.KILO_PORT_OFFSET = original;
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('mints one token for the exact scope and reuses the in-process cache', async () => {
  const standIn = await startStandIn();
  const paths = worktree();
  try {
    const cache = new Map<string, LocalUtsAccessToken>();
    const options = optionsFor(standIn, paths, cache);
    const first = await localUtsAccessToken({ account: ACCOUNT, scope: WRITE }, options);
    const second = await localUtsAccessToken({ account: ACCOUNT, scope: WRITE }, options);

    assert.equal(first.token, second.token);
    assert.equal(first.scope, WRITE);
    assert.equal(first.audience, 'session-ingest');
    assert.equal(first.subject, ACCOUNT.userId);
    assert.ok(first.expiresAt > Math.floor(Date.now() / 1000));

    const authorize = standIn.captures.filter(capture => capture.path === '/authorize');
    assert.equal(authorize.length, 1, 'the cache must avoid a second authorization');
    const request = authorize[0];
    assert.ok(request);
    assert.equal(request.headers.authorization, `Bearer ${HANDOFF_KEY}`);
    assert.equal(request.headers['x-kilo-local-account'], ACCOUNT.userId);
    assert.equal(request.headers['x-kilo-local-email'], ACCOUNT.email);
    const authorizeUrl = new URL(`${standIn.url}${request.path}${request.search}`);
    assert.equal(authorizeUrl.searchParams.get('client_id'), 'kilo-cli');
    assert.equal(authorizeUrl.searchParams.get('scope'), WRITE);
    assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authorizeUrl.searchParams.get('dpop_jkt'));

    const tokenRequest = standIn.captures.find(capture => capture.path === '/token');
    assert.ok(tokenRequest);
    const form = new URLSearchParams(tokenRequest.body);
    assert.equal(form.get('client_id'), 'kilo-cli');
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('redirect_uri')?.startsWith('http://127.0.0.1:'), true);
    assert.equal(form.get('redirect_uri')?.endsWith('/callback'), true);
    assert.equal(form.get('code_verifier')?.length, 43);
    verifyDpop(tokenRequest.headers.dpop as string | undefined, `${standIn.url}/token`);
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('refreshes a persisted grant instead of authorizing again', async () => {
  const standIn = await startStandIn();
  const paths = worktree();
  try {
    const first = await localUtsAccessToken(
      { account: ACCOUNT, scope: READ },
      optionsFor(standIn, paths, new Map())
    );
    const second = await localUtsAccessToken(
      { account: ACCOUNT, scope: READ },
      optionsFor(standIn, paths, new Map())
    );

    assert.equal(standIn.issuedTokens.length, 2);
    assert.equal(first.token, standIn.issuedTokens[0]);
    assert.equal(second.token, standIn.issuedTokens[1]);
    assert.notEqual(second.token, first.token);
    assert.equal(second.scope, READ);
    assert.equal(second.audience, 'session-ingest');
    assert.equal(second.subject, ACCOUNT.userId);
    assert.ok(second.expiresAt > Math.floor(Date.now() / 1000));
    assert.equal(standIn.captures.filter(capture => capture.path === '/authorize').length, 1);
    const tokenRequests = standIn.captures.filter(capture => capture.path === '/token');
    assert.equal(tokenRequests.length, 2);
    assert.equal(
      new URLSearchParams(tokenRequests[1]?.body ?? '').get('grant_type'),
      'refresh_token'
    );
    const initialDpopJwk = verifyDpop(
      tokenRequests[0]?.headers.dpop as string | undefined,
      `${standIn.url}/token`
    );
    const refreshDpopJwk = verifyDpop(
      tokenRequests[1]?.headers.dpop as string | undefined,
      `${standIn.url}/token`
    );
    assert.deepEqual(refreshDpopJwk, initialDpopJwk);

    const grants = readdirSync(paths.grantDir);
    assert.equal(grants.length, 1);
    const grantFile = join(paths.grantDir, grants[0] ?? '');
    assert.equal(statSync(grantFile).mode & 0o777, 0o600);
    assert.match(readFileSync(grantFile, 'utf8'), /stand-in-refresh-token/);
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('a refused authorization fails without writing a grant', async () => {
  const standIn = await startStandIn();
  const paths = worktree();
  standIn.authorizeErrors.push('invalid_scope');
  try {
    await assert.rejects(
      () =>
        localUtsAccessToken(
          { account: ACCOUNT, scope: 'session-ingest:sessions.share' },
          optionsFor(standIn, paths, new Map())
        ),
      /invalid_scope/
    );
    assert.equal(existsSync(paths.grantDir) ? readdirSync(paths.grantDir).length : 0, 0);
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('retries the identity-store import once when it asks to retry', async () => {
  const standIn = await startStandIn({ importFailures: 1 });
  const paths = worktree();
  try {
    const token = await localUtsAccessToken(
      { account: ACCOUNT, scope: WRITE },
      optionsFor(standIn, paths, new Map())
    );
    assert.equal(token.scope, WRITE);
    assert.equal(
      standIn.captures.filter(capture => capture.path === '/internal/accounts/import').length,
      2
    );
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('a 503 refresh fails the call instead of re-authorizing', async () => {
  const standIn = await startStandIn({ refreshFailures: 1 });
  const paths = worktree();
  try {
    await localUtsAccessToken(
      { account: ACCOUNT, scope: READ },
      optionsFor(standIn, paths, new Map())
    );
    const authorizations = standIn.captures.filter(capture => capture.path === '/authorize').length;

    await assert.rejects(
      () =>
        localUtsAccessToken(
          { account: ACCOUNT, scope: READ },
          optionsFor(standIn, paths, new Map())
        ),
      /UTS refresh answered 503/
    );
    assert.equal(
      standIn.captures.filter(capture => capture.path === '/authorize').length,
      authorizations,
      'a retryable refresh failure must not authorize a second grant'
    );
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('mints a session-sync token for the grants exchange scope', async () => {
  const standIn = await startStandIn();
  const paths = worktree();
  try {
    const token = await localUtsAccessToken(
      { account: ACCOUNT, scope: 'session-sync:grants.exchange' },
      optionsFor(standIn, paths, new Map())
    );
    assert.equal(token.audience, 'session-sync');
    assert.equal(token.scope, 'session-sync:grants.exchange');

    const authorize = standIn.captures.find(capture => capture.path === '/authorize');
    assert.ok(authorize);
    const authorizeUrl = new URL(`${standIn.url}${authorize.path}${authorize.search}`);
    assert.equal(authorizeUrl.searchParams.get('scope'), 'session-sync:grants.exchange');
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('refuses a non-loopback issuer before any request', async () => {
  const paths = worktree();
  try {
    await assert.rejects(
      () =>
        localUtsAccessToken(
          { account: ACCOUNT, scope: WRITE },
          {
            issuer: 'https://uts.kiloapps.io',
            tokenFile: paths.keyFile,
            identityFile: paths.identityFile,
            grantDir: paths.grantDir,
            verifyAccount: async () => {
              throw new Error('the account check must not run');
            },
          }
        ),
      /non-loopback origin/
    );
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('refuses a handoff key file another user can read', async () => {
  const standIn = await startStandIn();
  const paths = worktree();
  chmodSync(paths.keyFile, 0o644);
  try {
    await assert.rejects(
      () =>
        localUtsAccessToken(
          { account: ACCOUNT, scope: WRITE },
          optionsFor(standIn, paths, new Map())
        ),
      /owner-only/
    );
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('refuses a Web workload identity file another user can read', async () => {
  const standIn = await startStandIn();
  const paths = worktree();
  chmodSync(paths.identityFile, 0o644);
  try {
    await assert.rejects(
      () =>
        localUtsAccessToken(
          { account: ACCOUNT, scope: WRITE },
          optionsFor(standIn, paths, new Map())
        ),
      /owner-only/
    );
  } finally {
    await standIn.close();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

void test('the seed scopes are exactly the local receiver operations', () => {
  assert.deepEqual(
    [...LOCAL_UTS_SCOPES],
    [
      'session-ingest:sessions.read',
      'session-ingest:sessions.write',
      'session-ingest:sessions.share',
      'session-ingest:dev-connections.manage',
      'session-sync:grants.exchange',
    ]
  );
});

void test('only reserved synthetic domains are accepted', () => {
  for (const email of [
    'a@example.com',
    'a@sub.example.com',
    'a@example.test',
    'a@x.example.test',
  ]) {
    assert.equal(isSyntheticLocalEmail(email), true, email);
  }
  for (const email of ['a@kilocode.ai', 'a@example.org', 'A@example.com', 'a@sub.example.com.']) {
    assert.equal(isSyntheticLocalEmail(email), false, email);
  }
});
