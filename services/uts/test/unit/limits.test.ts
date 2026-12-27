import { UTS_ENDPOINTS, UTS_GRANT_TYPES, utsScopeEntry } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleToken, type TokenDeps } from '../../src/oauth/token-endpoint';
import {
  anonymousWriteRefusal,
  anonymousWriteRetryAfter,
  emailStartPlayDecodeAllowed,
  releaseRefusal,
  reserveRefusal,
  type RefusalReservation,
} from '../../src/signin/limits';
import { anonymousWriter, requestNetwork } from '../../src/signin/network';
import { ticketIssueRetryAfter } from '../../src/tickets/routes';

/**
 * The isolate's anonymous sign-in write limit (design 3, "Anonymous sign-in writes"). The windows
 * live in module state, so each test uses its own writers and its own clock.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

/** Spends the writer's 10 writes of the window that starts at `start`. */
function spend(address: string | null, start: number) {
  for (let write = 0; write < 10; write++) {
    expect(anonymousWriteRefusal(address, 'device_authorization', start + write)).toBeNull();
  }
}

describe('anonymous writer', () => {
  it('is the exact IPv4 address or the IPv6 /48', () => {
    expect(anonymousWriter('192.0.2.77')).toBe('192.0.2.77');
    expect(anonymousWriter('2001:db8:1:2::5')).toBe('2001:db8:1::/48');
    expect(anonymousWriter('2001:0db8:0001:ffff:ffff:ffff:ffff:ffff')).toBe('2001:db8:1::/48');
    expect(anonymousWriter('2001:db8::1')).toBe('2001:db8:0::/48');
    expect(anonymousWriter('1::2:3:4:5:6:7')).toBe('1:0:2::/48');
    expect(anonymousWriter('::ffff:192.0.2.1')).toBe('0:0:0::/48');
    expect(anonymousWriter(null)).toBeNull();
  });
});

describe('client address', () => {
  const clientIp = (header: string) =>
    requestNetwork(new Request('https://uts.test/', { headers: { 'CF-Connecting-IP': header } }))
      .clientIp;

  it('reads an IPv4-mapped IPv6 address as its IPv4 address, so it groups by that /24', () => {
    expect(clientIp('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(clientIp('::FFFF:c000:0201')).toBe('192.0.2.1');
    expect(clientIp('0:0:0:0:0:ffff:198.51.100.7')).toBe('198.51.100.7');
  });

  it('keeps other addresses as they are and drops what is not an address', () => {
    expect(clientIp('192.0.2.77')).toBe('192.0.2.77');
    expect(clientIp('2001:db8::1')).toBe('2001:db8::1');
    expect(clientIp('::1')).toBe('::1');
    expect(clientIp('64:ff9b::192.0.2.1')).toBe('64:ff9b::192.0.2.1');
    expect(clientIp('not an address')).toBeNull();
  });
});

describe('email start Play Integrity decode budget', () => {
  it('allows 60 decodes a minute per isolate, then refuses without spending another', () => {
    // A clock before every real request keeps this window out of the tests that run later.
    const start = 1_000_000;
    for (let decode = 0; decode < 60; decode++) {
      expect(emailStartPlayDecodeAllowed(start + decode)).toBe(true);
    }
    expect(emailStartPlayDecodeAllowed(start + 40_000)).toBe(false);
    expect(emailStartPlayDecodeAllowed(start + 59_999)).toBe(false);
    // The window ends a minute after its first decode.
    expect(emailStartPlayDecodeAllowed(start + 60_000)).toBe(true);
  });
});

describe('anonymous sign-in write limit', () => {
  it('allows 10 writes per writer per minute, then answers 429 with the seconds left', async () => {
    const start = 1_000_000;
    spend('198.51.1.1', start);
    const refused = anonymousWriteRefusal('198.51.1.1', 'device_authorization', start + 15_000);
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get('Retry-After')).toBe('45');
    expect(await refused?.json()).toEqual({ error: 'rate_limited' });
    // Under a second left still asks for one second.
    const last = anonymousWriteRefusal('198.51.1.1', 'device_authorization', start + 59_900);
    expect(last?.headers.get('Retry-After')).toBe('1');
  });

  it('counts each IPv4 host on its own, so one host cannot block its /24', () => {
    const start = 1_250_000;
    spend('198.51.7.1', start);
    expect(anonymousWriteRefusal('198.51.7.1', 'device_authorization', start + 1)).not.toBeNull();
    expect(anonymousWriteRefusal('198.51.7.2', 'device_authorization', start + 1)).toBeNull();
  });

  it('counts every address of one IPv6 /64, and of its /48, as one writer', () => {
    const start = 1_500_000;
    for (let host = 0; host < 10; host++) {
      const address = `2001:db8:5:${host % 2}:${host.toString(16)}::1`;
      expect(anonymousWriteRefusal(address, 'device_authorization', start)).toBeNull();
    }
    expect(
      anonymousWriteRefusal('2001:db8:5:0:ffff::9', 'device_authorization', start)
    ).not.toBeNull();
    expect(anonymousWriteRefusal('2001:db8:6::1', 'device_authorization', start)).toBeNull();
  });

  it('starts a new window a minute after the first write', () => {
    const start = 2_000_000;
    spend('198.51.2.1', start);
    expect(
      anonymousWriteRefusal('198.51.2.1', 'device_authorization', start + 59_999)
    ).not.toBeNull();
    expect(anonymousWriteRefusal('198.51.2.1', 'device_authorization', start + 60_000)).toBeNull();
  });

  it('counts each network on its own, over both write kinds', () => {
    const start = 3_000_000;
    for (let write = 0; write < 5; write++) {
      expect(anonymousWriteRefusal('198.51.3.1', 'device_authorization', start)).toBeNull();
      expect(anonymousWriteRefusal('198.51.3.1', 'email_sign_in_start', start)).toBeNull();
    }
    expect(anonymousWriteRefusal('198.51.3.1', 'email_sign_in_start', start)).not.toBeNull();
    expect(anonymousWriteRefusal('198.51.4.1', 'email_sign_in_start', start)).toBeNull();
  });

  it('shares one window among requests without an address', () => {
    const start = 4_000_000;
    spend(null, start);
    expect(anonymousWriteRefusal(null, 'email_sign_in_start', start + 1)).not.toBeNull();
  });

  it('logs a refusal as an auth action that stored nothing, and a write it allows not at all', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const start = 5_000_000;
    spend('198.51.5.1', start);
    expect(log).not.toHaveBeenCalled();
    anonymousWriteRefusal('198.51.5.1', 'email_sign_in_start', start + 1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({
      event: 'auth_action',
      action: 'email_sign_in_start',
      outcome: 'rate_limited',
      stored: false,
    });
  });

  it('gives SSO starts their own 60 a minute, apart from the shared 10', () => {
    const start = 3_000_000;
    const office = '198.51.9.9';
    for (let write = 0; write < 60; write++) {
      expect(anonymousWriteRetryAfter(office, 'sso_sign_in_start', start + write)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'sso_sign_in_start', start + 30_000)).toBe(30);
    // The SSO starts left the shared window untouched: 10 more writes of other kinds pass.
    for (let write = 0; write < 10; write++) {
      expect(anonymousWriteRetryAfter(office, 'provider_sign_in_start', start + write)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'email_sign_in_start', start + 100)).toBe(60);
  });

  it('gives IdP-initiated starts their own 60 a minute, apart from the address form', () => {
    const start = 3_200_000;
    const office = '198.51.9.11';
    for (let click = 0; click < 60; click++) {
      expect(anonymousWriteRetryAfter(office, 'sso_idp_start', start + click)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'sso_idp_start', start + 30_000)).toBe(30);
    // The tile clicks left the address form's SSO starts their own 60.
    for (let begin = 0; begin < 60; begin++) {
      expect(anonymousWriteRetryAfter(office, 'sso_sign_in_start', start + begin)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'sso_sign_in_start', start + 30_000)).toBe(30);
  });

  it('gives the card’s own POST its window before its lookup, leaving the GETs theirs', () => {
    const start = 3_700_000;
    const office = '198.51.9.12';
    for (let post = 0; post < 60; post++) {
      expect(anonymousWriteRetryAfter(office, 'sso_connection_confirm', start + post)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'sso_connection_confirm', start + 30_000)).toBe(30);
    // A bogus POST never uses up the card GETs it shares an address with.
    for (let lookup = 0; lookup < 60; lookup++) {
      expect(anonymousWriteRetryAfter(office, 'sso_connection_lookup', start + lookup)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'sso_connection_lookup', start + 30_000)).toBe(30);
  });

  it('gives the SSO-domain lookup its own window, so it leaves the start its 60', () => {
    const start = 3_500_000;
    const office = '198.51.9.10';
    for (let lookup = 0; lookup < 60; lookup++) {
      expect(anonymousWriteRetryAfter(office, 'sso_domain_lookup', start + lookup)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'sso_domain_lookup', start + 30_000)).toBe(30);
    // The 60 lookups of optional and required addresses left every start its own slot.
    for (let begin = 0; begin < 60; begin++) {
      expect(anonymousWriteRetryAfter(office, 'sso_sign_in_start', start + begin)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'sso_sign_in_start', start + 30_000)).toBe(30);
  });

  it('limits metadata fetches to two per IPv4 /24, apart from sign-in writes', () => {
    const start = 4_000_000;
    const network = '198.51.10.10';
    expect(anonymousWriteRetryAfter(network, 'client_metadata_fetch', start)).toBeNull();
    expect(anonymousWriteRetryAfter('198.51.10.11', 'client_metadata_fetch', start)).toBeNull();
    expect(anonymousWriteRetryAfter('198.51.10.12', 'client_metadata_fetch', start + 15_000)).toBe(
      45
    );
    expect(anonymousWriteRetryAfter('198.51.11.10', 'client_metadata_fetch', start)).toBeNull();
    expect(anonymousWriteRetryAfter(network, 'passkey_sign_in_challenge', start)).toBeNull();
  });

  it('limits dynamic client registrations to 10 per IPv4 /24 and IPv6 /48, apart from metadata fetches', () => {
    const start = 4_500_000;
    for (let i = 0; i < 10; i++) {
      expect(
        anonymousWriteRetryAfter(`198.51.20.${10 + i}`, 'client_registration', start)
      ).toBeNull();
    }
    expect(anonymousWriteRetryAfter('198.51.20.99', 'client_registration', start + 15_000)).toBe(
      45
    );
    expect(anonymousWriteRetryAfter('198.51.21.10', 'client_registration', start)).toBeNull();
    expect(anonymousWriteRetryAfter('198.51.20.10', 'client_metadata_fetch', start)).toBeNull();

    for (let i = 0; i < 10; i++) {
      expect(
        anonymousWriteRetryAfter(`2001:db8:abcd:${i + 1}::1`, 'client_registration', start)
      ).toBeNull();
    }
    expect(
      anonymousWriteRetryAfter('2001:db8:abcd:ffff::2', 'client_registration', start + 20_000)
    ).toBe(40);
    expect(anonymousWriteRetryAfter('2001:db8:abce:1::1', 'client_registration', start)).toBeNull();
  });

  it('gives passkey sign-in challenges their own 60 a minute, so page views leave the email starts', () => {
    const start = 5_500_000;
    const office = '198.51.11.11';
    // The passkey button's challenges never use up an email or provider start.
    for (let view = 0; view < 60; view++) {
      expect(
        anonymousWriteRetryAfter(office, 'passkey_sign_in_challenge', start + view)
      ).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'passkey_sign_in_challenge', start + 30_000)).toBe(30);
    for (let write = 0; write < 10; write++) {
      expect(anonymousWriteRetryAfter(office, 'email_sign_in_start', start + write)).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'email_sign_in_start', start + 100)).toBe(60);
  });

  it('caps the passkey autofill at 30 a minute, leaving the button its 60', () => {
    const start = 5_600_000;
    const office = '198.51.12.12';
    // 60 ordinary page loads ask for a conditional challenge; only 30 pass, the rest say
    // nothing, as a dismissed autofill does, and the anonymous writes stay bounded.
    const views = Array.from({ length: 60 }, (_, view) =>
      anonymousWriteRetryAfter(office, 'passkey_autofill_challenge', start + view)
    );
    expect(views.filter(after => after === null)).toHaveLength(30);
    expect(anonymousWriteRetryAfter(office, 'passkey_autofill_challenge', start + 40_000)).toBe(20);
    // Every button press after those 60 page loads still gets its challenge.
    for (let press = 0; press < 60; press++) {
      expect(
        anonymousWriteRetryAfter(office, 'passkey_sign_in_challenge', start + press)
      ).toBeNull();
    }
    expect(anonymousWriteRetryAfter(office, 'passkey_sign_in_challenge', start + 30_000)).toBe(30);
  });

  it('keeps one saturated bucket from locking out unrelated buckets and authenticated lookups', () => {
    const start = 9_000_000;
    for (let index = 0; index < 10_000; index++) {
      const address = ['127', 0, index >> 8, index & 255].join('.');
      expect(anonymousWriteRefusal(address, 'device_authorization', start)).toBeNull();
    }
    // A fresh writer is admitted by evicting the oldest unspent window in the saturated bucket.
    expect(anonymousWriteRefusal('127.1.0.1', 'device_authorization', start)).toBeNull();
    // ...while unrelated buckets still admit writes.
    expect(anonymousWriteRetryAfter('127.1.0.1', 'secret_crud_lookup', start)).toBeNull();
    expect(anonymousWriteRetryAfter('127.1.0.1', 'sso_sign_in_start', start)).toBeNull();
    expect(anonymousWriteRetryAfter('127.1.0.1', 'passkey_sign_in_challenge', start)).toBeNull();

    // Refusal reservations admit and release within their own buckets.
    for (const action of ['token_exchange', 'client_assertion', 'userinfo'] as const) {
      const reserved = reserveRefusal('127.1.0.1', action, start);
      expect(reserved.allowed).toBe(true);
      if (!reserved.allowed) continue;
      releaseRefusal(reserved.reservation);
      for (let refusal = 0; refusal < 120; refusal++) {
        expect(reserveRefusal('127.1.0.1', action, start).allowed).toBe(true);
      }
      expect(reserveRefusal('127.1.0.1', action, start).allowed).toBe(false);
    }
  });
});

describe('token exchange refusal limit', () => {
  /** One entry of the writer at `address` into the token-exchange window. */
  const enter = (address: string | null, now: number) =>
    reserveRefusal(address, 'token_exchange', now);

  it('B3-C12: refuses a writer past 120 charged refusals with the remaining window', () => {
    const start = 7_000_000;
    const office = '198.51.14.14';
    for (let refusal = 0; refusal < 120; refusal++) {
      expect(enter(office, start + refusal).allowed).toBe(true);
    }
    expect(enter(office, start + 30_000)).toEqual({
      allowed: false,
      retryAfterSeconds: 30,
    });
    expect(enter('198.51.14.15', start + 30_000).allowed).toBe(true);
    expect(enter(office, start + 60_000).allowed).toBe(true);
  });

  it('counts a null address in the shared unknown bucket, and releases a success reservation', () => {
    const start = Date.now();
    // 120 entry reservations with no connecting address share one bucket.
    let released: RefusalReservation | undefined;
    for (let reserve = 0; reserve < 120; reserve++) {
      const entry = enter(null, start + reserve);
      expect(entry.allowed).toBe(true);
      if (reserve === 0 && entry.allowed) released = entry.reservation;
    }
    expect(enter(null, start + 30_000)).toEqual({
      allowed: false,
      retryAfterSeconds: 30,
    });
    // A named writer is a different bucket.
    expect(enter('198.51.14.99', start + 30_000).allowed).toBe(true);
    // Releasing one reservation (a success) frees exactly one slot, and only once.
    if (released === undefined) throw new Error('expected an allowed reservation to release');
    releaseRefusal(released);
    releaseRefusal(released);
    expect(enter(null, start + 30_002).allowed).toBe(true);
    expect(enter(null, start + 30_003).allowed).toBe(false);
  });

  it('does not decrement the next window when a reservation from the last window releases', () => {
    const start = 8_000_000;
    const office = '198.51.14.20';
    const first = enter(office, start);
    if (!first.allowed) throw new Error('expected the first window to admit');
    // Fill the first window, then cross the 60-second boundary into a fresh one.
    for (let refusal = 1; refusal < 120; refusal++) {
      expect(enter(office, start + refusal).allowed).toBe(true);
    }
    expect(enter(office, start + 30_000).allowed).toBe(false);
    for (let refusal = 0; refusal < 120; refusal++) {
      expect(enter(office, start + 60_000 + refusal).allowed).toBe(true);
    }
    expect(enter(office, start + 90_000).allowed).toBe(false);
    // Releasing the window-1 reservation must not uncharge window 2's full count.
    releaseRefusal(first.reservation);
    expect(enter(office, start + 90_001).allowed).toBe(false);
  });

  it('reserves concurrent entries atomically, so refusals past 120 never reach the grant step', async () => {
    let entered = 0;
    let settled = 0;
    const gate = Promise.withResolvers<void>();
    const deps: TokenDeps = {
      config: {
        environment: 'development',
        endpoints: UTS_ENDPOINTS.development,
        jurisdiction: 'none',
        relyingParty: { rpId: 'localhost', origins: ['http://localhost'] },
        managerBaseUrl: null,
        loginRotation: { status: 'off' },
      },
      grants: async () => {
        throw new Error('unexpected grants read');
      },
      refusals: {
        write: async () => undefined,
        background: () => undefined,
        windows: new Map(),
        now: Date.now,
      },
      scopes: utsScopeEntry,
      sign: async () => {
        throw new Error('unexpected sign');
      },
      publish: async () => 'published',
      deviceCodeGrant: async () => ({
        status: 'served',
        grant: async () => {
          entered += 1;
          await gate.promise;
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        },
      }),
      webClient: async () => null,
      exchange: null,
      homeWidgetGrant: async () => {
        throw new Error('unexpected home-widget exchange');
      },
      attestation: async () => ({ kind: 'unavailable' }),
    };
    const requests = Array.from({ length: 130 }, () =>
      handleToken(
        new Request('https://uts.example/token', {
          method: 'POST',
          headers: { 'CF-Connecting-IP': '203.0.113.77' },
          body: new URLSearchParams({
            grant_type: UTS_GRANT_TYPES.deviceCode,
            device_code: 'code',
            client_id: 'kilo-cli',
          }),
        }),
        deps
      ).then(response => {
        settled += 1;
        return response;
      })
    );
    // While the first 120 grant steps are still in flight, the other 10 were refused at entry.
    await vi.waitFor(() => {
      expect(entered).toBe(120);
      expect(settled).toBe(10);
    });
    gate.resolve();
    const responses = await Promise.all(requests);
    expect(responses.filter(response => response.status === 429)).toHaveLength(10);
    expect(responses.filter(response => response.status === 400)).toHaveLength(120);
    expect(entered).toBe(120);
  });
});

describe('ticket issue limit', () => {
  it('answers a wait once one network spent its 120 ticket requests of the minute', () => {
    const start = Date.UTC(2026, 0, 1, 12);
    const request = (ip: string) =>
      new Request('https://uts.example/tickets', { headers: { 'CF-Connecting-IP': ip } });
    for (let issue = 0; issue < 120; issue++) {
      expect(ticketIssueRetryAfter(request('198.51.13.13'), start + issue)).toBeNull();
    }
    expect(ticketIssueRetryAfter(request('198.51.13.13'), start + 30_000)).toBe(30);
    expect(ticketIssueRetryAfter(request('198.51.13.14'), start + 30_000)).toBeNull();
    expect(ticketIssueRetryAfter(request('198.51.13.13'), start + 60_000)).toBeNull();
  });

  it('admits new networks at the 10,000 cap while keeping spent windows', () => {
    const start = Date.now() + 10 * 60_000;
    for (let write = 0; write < 10; write++) {
      expect(anonymousWriteRefusal('198.51.6.1', 'device_authorization', start + write)).toBeNull();
    }
    let refused = 0;
    for (let index = 0; index < 10_000; index++) {
      const address = `10.${index >> 8}.${index & 255}.1`;
      if (anonymousWriteRefusal(address, 'device_authorization', start + 1) !== null) refused += 1;
    }
    // Once the cap fills, unspent windows are evicted and new networks are still admitted.
    expect(refused).toBe(0);
    // The first network's spent window survived the churn: it is still rate limited.
    expect(anonymousWriteRefusal('198.51.6.1', 'device_authorization', start + 2)?.status).toBe(
      429
    );
  });
});
