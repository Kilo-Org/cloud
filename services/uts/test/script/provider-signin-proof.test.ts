import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_PROOF_PAGE_BYTES,
  diagnosticField,
  offersSummary,
  offStartProblems,
  pageProblems,
  parseExpectedProviders,
  providersOnPage,
  readBoundedText,
  startProblems,
  startSummary,
  type StartAnswer,
} from '../../scripts/provider-start';
import { cookieHeaderBinder, flowBinder } from '../../src/signin/flows';

/** The checks of the provider sign-in proof (scripts/provider-signin-proof.ts), on synthetic answers. */

const ISSUER = 'https://uts.kiloapps.io';
const CHALLENGE = 'A'.repeat(43);
/** The binder cookie's name for `state`: 16 hexadecimal digits of its SHA-256 (src/signin/flows.ts). */
const binderName = (state: string) =>
  `__Host-uts_flow_${createHash('sha256').update(state).digest('hex').slice(0, 16)}`;
/** A binder value of the shape `randomCredential()` gives: 43 base64url characters (synthetic). */
const BINDER_VALUE = `${'b'.repeat(41)}-_`;
const BINDER = `${binderName('state-value')}=${BINDER_VALUE}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=None`;

function answer(location: string, edit: Partial<StartAnswer> = {}): StartAnswer {
  return { status: 303, location, setCookies: [BINDER], ...edit };
}

function githubLocation(params: Record<string, string> = {}): string {
  const url = new URL('https://github.com/login/oauth/authorize');
  const values = {
    response_type: 'code',
    client_id: 'github-client',
    redirect_uri: `${ISSUER}/signin/oauth/github/callback`,
    scope: 'read:user user:email',
    state: 'state-value',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...params,
  };
  for (const [name, value] of Object.entries(values)) url.searchParams.set(name, value);
  return url.toString();
}

describe('expected providers', () => {
  it('reads provider=client id pairs, and none from an empty value', () => {
    expect([
      ...parseExpectedProviders('github=Ov23abc, google=1-a.apps.googleusercontent.com'),
    ]).toEqual([
      ['github', 'Ov23abc'],
      ['google', '1-a.apps.googleusercontent.com'],
    ]);
    expect(parseExpectedProviders('').size).toBe(0);
  });

  it('refuses an unknown provider, a missing client id and a provider named twice', () => {
    expect(() => parseExpectedProviders('myspace=abc')).toThrow();
    expect(() => parseExpectedProviders('github')).toThrow();
    expect(() => parseExpectedProviders('github=a b')).toThrow();
    expect(() => parseExpectedProviders('github=a,github=b')).toThrow('twice');
  });
});

describe('the sign-in page', () => {
  const html =
    '<ul><li><a href="/signin/oauth/google/start?return_to=%2Fsignin%2Fpasskeys">Google</a></li>' +
    '<li><a href="/signin/oauth/github/start?return_to=%2Fsignin%2Fpasskeys">GitHub</a></li></ul>';

  it('passes when it offers exactly the expected providers', () => {
    const listed = providersOnPage(html);
    expect(listed).toEqual(['google', 'github']);
    expect(pageProblems(listed, parseExpectedProviders('github=a,google=b'))).toEqual([]);
  });

  it('passes a page with no provider when none is expected', () => {
    expect(pageProblems(providersOnPage('<main></main>'), parseExpectedProviders(''))).toEqual([]);
  });

  it('fails a missing and an unexpected provider', () => {
    expect(
      pageProblems(providersOnPage(html), parseExpectedProviders('github=a,gitlab=c'))
    ).toEqual(['does not offer gitlab', 'offers google beyond the expected']);
  });
});

describe('a provider start', () => {
  it('passes the redirect the issuer sends, and summarizes only public values', async () => {
    const start = answer(githubLocation());
    expect(await startProblems(ISSUER, 'github', 'github-client', start)).toEqual([]);
    const summary = startSummary(start);
    expect(summary).toBe(
      `303 to https://github.com/login/oauth/authorize, client_id github-client, redirect_uri ${ISSUER}/signin/oauth/github/callback, PKCE S256, binder cookie`
    );
    expect(summary).not.toContain('state-value');
    expect(summary).not.toContain(CHALLENGE);
  });

  it('requires the nonce of an OpenID Connect provider', async () => {
    const url = new URL('https://gitlab.com/oauth/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', 'gitlab-client');
    url.searchParams.set('redirect_uri', `${ISSUER}/signin/oauth/gitlab/callback`);
    url.searchParams.set('scope', 'openid email');
    url.searchParams.set('state', 'state-value');
    url.searchParams.set('code_challenge', CHALLENGE);
    url.searchParams.set('code_challenge_method', 'S256');
    expect(await startProblems(ISSUER, 'gitlab', 'gitlab-client', answer(url.toString()))).toEqual([
      'nonce is absent, repeated or malformed',
    ]);
    url.searchParams.set('nonce', 'nonce-value');
    expect(await startProblems(ISSUER, 'gitlab', 'gitlab-client', answer(url.toString()))).toEqual(
      []
    );
  });

  it('fails another host, client id, redirect URI or PKCE method without naming a secret value', async () => {
    const location = githubLocation({
      client_id: 'other-client',
      redirect_uri: 'https://other.kiloapps.io/signin/oauth/github/callback',
      code_challenge_method: 'plain',
      code_challenge: 'short',
    }).replace('https://github.com/', 'https://github.example/');
    const problems = await startProblems(ISSUER, 'github', 'github-client', answer(location));
    expect(problems).toEqual([
      'redirects to https://github.example/login/oauth/authorize; expected https://github.com/login/oauth/authorize',
      'client_id is other-client; expected github-client',
      `redirect_uri is https://other.kiloapps.io/signin/oauth/github/callback; expected ${ISSUER}/signin/oauth/github/callback`,
      'code_challenge is absent, repeated or malformed',
      'code_challenge_method is plain; expected S256',
    ]);
    expect(problems.join('\n')).not.toContain('short');
  });

  it('passes a binder cookie whose attribute names and values carry spaces or other cases', async () => {
    const spaced = `${binderName('state-value')}=${BINDER_VALUE} ; path = / ; max-age = 600 ; SECURE ; httponly ; samesite = none`;
    expect(
      await startProblems(
        ISSUER,
        'github',
        'github-client',
        answer(githubLocation(), { setCookies: [spaced] })
      )
    ).toEqual([]);
  });

  it('passes a binder cookie whose Max-Age carries leading zeros', async () => {
    expect(
      await startProblems(
        ISSUER,
        'github',
        'github-client',
        answer(githubLocation(), { setCookies: [BINDER.replace('Max-Age=600', 'Max-Age=0600')] })
      )
    ).toEqual([]);
  });

  it('checks the binder cookie a browser keeps: the last one of its name', async () => {
    const problem =
      'sets no unexpired Secure, HttpOnly, SameSite=None, Path=/, host-only binder cookie named for the state';
    const expired = BINDER.replace('Max-Age=600', 'Max-Age=0');
    const unrelated = `other=${BINDER_VALUE}; Path=/; Max-Age=0`;
    const cases: [setCookies: string[], problems: string[]][] = [
      [[BINDER, expired], [problem]],
      [[BINDER, ` ${expired}`], [problem]],
      [[expired, BINDER], []],
      [[BINDER, unrelated], []],
    ];
    for (const [setCookies, problems] of cases) {
      expect(
        await startProblems(
          ISSUER,
          'github',
          'github-client',
          answer(githubLocation(), { setCookies })
        )
      ).toEqual(problems);
    }
  });

  it('accepts a binder value exactly when the callback reads a binder from the Cookie a browser sends back', async () => {
    const name = binderName('state-value');
    const callbackReads = (value: string) => {
      const header = `${name}=${value}`;
      const binder = cookieHeaderBinder(header, name);
      expect(flowBinder(new Request(ISSUER, { headers: { Cookie: header } }), name)).toBe(binder);
      return binder;
    };
    const proofAccepts = async (value: string) => {
      const setCookies = [BINDER.replace(`=${BINDER_VALUE};`, `=${value};`)];
      const problems = await startProblems(
        ISSUER,
        'github',
        'github-client',
        answer(githubLocation(), { setCookies })
      );
      return problems.length === 0;
    };
    const cases: [value: string, binder: string | null][] = [
      [BINDER_VALUE, BINDER_VALUE],
      [`${BINDER_VALUE}\u00A0`, BINDER_VALUE],
      ['\u00A0', null],
      [`\u00A0${BINDER_VALUE}`, null],
      ['binder', null],
      [BINDER_VALUE.slice(1), null],
      [`${BINDER_VALUE}b`, null],
      [BINDER_VALUE.replace('-', '+'), null],
    ];
    for (const [value, binder] of cases) {
      expect(callbackReads(value)).toBe(binder);
      expect(await proofAccepts(value)).toBe(binder !== null);
    }
    // Browsers refuse a value that still holds a control character after the trim of spaces and
    // tabs, such as a tab that a no-break space keeps from the trim, or a tab inside the value.
    const refused = [
      `${BINDER_VALUE}\t\u00A0`,
      `${BINDER_VALUE.slice(0, 20)}\t${BINDER_VALUE.slice(20)}`,
    ];
    for (const value of refused) {
      expect(await proofAccepts(value)).toBe(false);
    }
  });

  it('fails a binder cookie a browser would refuse, script could read or the callback would not find or accept', async () => {
    const location = githubLocation();
    const problem =
      'sets no unexpired Secure, HttpOnly, SameSite=None, Path=/, host-only binder cookie named for the state';
    const refused = [
      [],
      [BINDER.replace('; HttpOnly', '')],
      [BINDER.replace('; Secure', '')],
      [BINDER.replace('; Path=/', '')],
      [BINDER.replace('Path=/', 'Path=/signin')],
      [BINDER.replace('Path=/', 'Path=\u00A0/')],
      [`${BINDER}; Domain=kiloapps.io`],
      [`${BINDER}; Domain =kiloapps.io`],
      [`${BINDER}; domain=`],
      [BINDER.replace('Path=/', 'Path=/; Path =/signin')],
      [BINDER.replace('Secure', 'Secure=1')],
      [BINDER.replace('HttpOnly', 'HttpOnly=1')],
      [BINDER.replace('; SameSite=None', '')],
      [BINDER.replace('SameSite=None', 'SameSite=Lax')],
      [BINDER.replace('Max-Age=600', 'Max-Age=0')],
      [BINDER.replace('Max-Age=600', 'Max-Age=000')],
      [BINDER.replace(binderName('state-value'), binderName('other-state'))],
      [BINDER.replace(`=${BINDER_VALUE};`, '=;')],
      [BINDER.replace(`=${BINDER_VALUE};`, '=\u00A0;')],
      [BINDER.replace(`=${BINDER_VALUE};`, `=\u00A0${BINDER_VALUE};`)],
      [BINDER.replace(`=${BINDER_VALUE};`, '=binder;')],
      [BINDER.replace(`=${BINDER_VALUE};`, `=${BINDER_VALUE.slice(1)};`)],
      [BINDER.replace(`=${BINDER_VALUE};`, `=${BINDER_VALUE.replace('-', '+')};`)],
    ];
    for (const setCookies of refused) {
      const problems = await startProblems(
        ISSUER,
        'github',
        'github-client',
        answer(location, { setCookies })
      );
      expect(problems).toEqual([problem]);
      expect(problems.join('\n')).not.toContain('state-value');
    }
    const repeatedState = `${location}&state=state-value`;
    expect(await startProblems(ISSUER, 'github', 'github-client', answer(repeatedState))).toEqual([
      'state is absent, repeated or malformed',
      problem,
    ]);
  });

  it('fails a start that does not redirect, such as a misconfigured or unavailable provider', async () => {
    expect(
      await startProblems(ISSUER, 'github', 'github-client', answer('', { status: 500 }))
    ).toEqual(['answers 500; expected 303']);
    expect(
      await startProblems(ISSUER, 'github', 'github-client', answer('', { status: 503 }))
    ).toEqual(['answers 503; expected 303']);
    expect(
      await startProblems(ISSUER, 'github', 'github-client', answer('', { location: null }))
    ).toEqual(['answers 303 without a valid Location']);
  });
});

describe('bounded CI diagnostics', () => {
  it('names each offered provider in the summary, never an index-truncated field', () => {
    expect(offersSummary(['github', 'google'])).toBe('github, google');
    expect(offersSummary([])).toBe('no provider');
  });

  it('escapes control characters and bounds long fields', () => {
    expect(diagnosticField('a\nb\rc\\d')).toBe('a\\x0ab\\x0dc\\\\d');
    const long = diagnosticField('x'.repeat(500));
    expect(long.length).toBeLessThanOrEqual(120 + '[truncated]'.length);
    expect(long.endsWith('[truncated]')).toBe(true);
  });

  it('never lets a listed provider name inject a log line or run unbounded', () => {
    const listed = providersOnPage(
      `<a href="/signin/oauth/${'p'.repeat(300)}/start?x">x</a>` +
        `<a href="/signin/oauth/evil%0aFAKE-PASS/start?x">y</a>`
    );
    const problems = pageProblems(listed, parseExpectedProviders(''));
    expect(problems).toHaveLength(1);
    expect(problems[0]).not.toContain('\n');
    expect(problems[0]?.length).toBeLessThanOrEqual(400);
  });

  it('bounds and escapes hostile redirect parameter values', async () => {
    const hostile = `bad\nFAKE ${'y'.repeat(300)}`;
    const location = githubLocation({ client_id: hostile });
    const problems = await startProblems(ISSUER, 'github', 'github-client', answer(location));
    const text = problems.join('\n');
    expect(text).toContain('client_id is bad\\x0aFAKE');
    expect(text).not.toContain('FAKE\n');
    expect(problems[0]?.length).toBeLessThanOrEqual(400);
  });

  it('repeats a parameter as a fixed code without echoing its many values', async () => {
    const location = `${githubLocation()}&client_id=one&client_id=two`;
    const problems = await startProblems(ISSUER, 'github', 'github-client', answer(location));
    expect(problems).toContain('client_id is repeated; expected github-client');
  });

  it('reads a small page and refuses an oversized one at the byte cap', async () => {
    await expect(readBoundedText(new Response('<main>ok</main>'))).resolves.toBe('<main>ok</main>');
    await expect(readBoundedText(new Response('x'.repeat(MAX_PROOF_PAGE_BYTES)))).resolves.toBe(
      'x'.repeat(MAX_PROOF_PAGE_BYTES)
    );
    await expect(
      readBoundedText(new Response('x'.repeat(MAX_PROOF_PAGE_BYTES + 1)))
    ).resolves.toBeNull();
  });

  it('reads a missing body as empty text', async () => {
    await expect(readBoundedText(new Response(null))).resolves.toBe('');
  });
});

describe('the start of a provider the issuer must not offer', () => {
  it('passes 404, a provider with no client id set', () => {
    expect(offStartProblems(404)).toEqual([]);
  });

  it('fails a server error, an unavailable or an offered provider, which the page shows the same as off', () => {
    expect(offStartProblems(500)).toEqual([
      'answers 500 (server error, for example a provider configured but its secret missing); expected 404 (off)',
    ]);
    expect(offStartProblems(503)).toEqual([
      'answers 503 (temporarily unavailable, for example the secret bundle or the database); expected 404 (off)',
    ]);
    expect(offStartProblems(303)).toEqual(['answers 303 (offered); expected 404 (off)']);
    expect(offStartProblems(429)).toEqual(['answers 429; expected 404 (off)']);
  });
});
