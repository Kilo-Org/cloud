/* oxlint-disable max-lines -- link confirmation, canonical-host, and invalid-link regressions share one Alert/trust mock harness */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  confirmAndOpenMarkdownLink,
  confirmAndOpenViewLink,
  formatLinkHost,
} from './markdown-link-confirm';

const { alert } = vi.hoisted(() => ({ alert: vi.fn() }));
vi.mock('react-native', () => ({ Alert: { alert } }));

const { openExternalUrl } = vi.hoisted(() => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl }));

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: toastError } }));

const { trusted, getTrustedHostsHasLoaded, isTrustedHost, trustHost } = vi.hoisted(() => {
  const trustedHosts = new Set<string>();
  const hasLoaded = vi.fn(() => true);
  const trust = vi.fn((host: string) => {
    trustedHosts.add(host);
  });
  const isTrusted = vi.fn((host: string) => trustedHosts.has(host));
  return {
    trusted: trustedHosts,
    getTrustedHostsHasLoaded: hasLoaded,
    trustHost: trust,
    isTrustedHost: isTrusted,
  };
});
vi.mock('@/lib/hooks/use-trusted-hosts', () => ({
  getTrustedHostsHasLoaded,
  isTrustedHost,
  trustHost,
}));

type AlertButtons = { text: string; style?: string; onPress?: () => void }[];

type AlertCall = [string, string, AlertButtons];

beforeEach(() => {
  alert.mockReset();
  openExternalUrl.mockReset();
  toastError.mockReset();
  trusted.clear();
  getTrustedHostsHasLoaded.mockImplementation(() => true);
  trustHost.mockClear();
  isTrustedHost.mockClear();
});

describe('formatLinkHost', () => {
  it('lowercases the hostname', () => {
    expect(formatLinkHost('https://Example.COM/path')).toBe('example.com');
  });

  it('keeps a non-default port', () => {
    expect(formatLinkHost('https://example.com:8080/p')).toBe('example.com:8080');
    expect(formatLinkHost('http://example.com:3000')).toBe('example.com:3000');
  });

  it('drops a default port', () => {
    expect(formatLinkHost('https://example.com:443/p')).toBe('example.com');
    expect(formatLinkHost('http://example.com:80/p')).toBe('example.com');
  });

  it('canonicalizes ports and keys the host the native client reaches', () => {
    expect(formatLinkHost('https://example.com:0443/p')).toBe('example.com');
    expect(formatLinkHost('http://example.com:0443/p')).toBe('example.com:443');
    expect(formatLinkHost('https://example.com:099/p')).toBe('example.com:99');
    expect(formatLinkHost('https://example.com:65536/p')).toBeNull();
    const bracketedV6 = `[${['2001', 'DB8', '', '1'].join(':')}]:8443`;
    expect(formatLinkHost(`https://${bracketedV6}/p`)).toBe(bracketedV6.toLowerCase());
    expect(formatLinkHost('https://[2001:0DB8:0:0:0:0:0:1]:8443/p')).toBe('[2001:db8::1]:8443');
    expect(formatLinkHost('https://attacker.com/x@example.test/p')).toBe('attacker.com');
  });

  it('returns null for an unparseable value', () => {
    expect(formatLinkHost('not a url')).toBeNull();
    expect(formatLinkHost('https://')).toBeNull();
  });

  it.each([
    'https://0x100000000/p',
    'https://127.0.0.0x100000000/p',
    'https://4294967296/p',
    'https://08/p',
  ])('fails closed for an overflowing or ambiguous IPv4 host in %s', href => {
    expect(formatLinkHost(href)).toBeNull();
  });

  it('keys the same canonical host that the browser opens', () => {
    expect(formatLinkHost('https://аpple.com/p')).toBe('xn--pple-43d.com');
    expect(formatLinkHost('https://example。com/p')).toBe('example.com');
    expect(formatLinkHost('https://2130706433/p')).toBe('127.0.0.1');
    expect(formatLinkHost('https://0x7f.1/p')).toBe('127.0.0.1');
    expect(formatLinkHost('https://xn--mnchen-3ya.de/p')).toBe('xn--mnchen-3ya.de');
  });

  it('maps UTS #46 compatibility letters instead of punycoding them', () => {
    expect(formatLinkHost('https://\u017Fecure.com/p')).toBe('secure.com');
    expect(formatLinkHost('https://\u1E9B.com/p')).toBe('xn--tig.com');
  });

  it.each([
    'https://ex\u200Bample.com/p',
    'https://ex\u202Eample.com/p',
    'https://ex\uFEFFample.com/p',
    'https://a\u200Cb.com/p',
    'https://a\u200Db.com/p',
    'https://\u2488\u2489\u248A/p',
    'https://\u2488com/p',
    'https://a\u2044b.com/p',
    'https://a\u06DDb.com/p',
    'https://./p',
    'https://example..com/p',
    'https://xn--a.com/p',
    'https://xn---.com/p',
  ])('fails closed instead of rewriting a disallowed IDNA host in %s', href => {
    expect(formatLinkHost(href)).toBeNull();
  });

  it.each([
    String.raw`https://trusted.com\@evil.com/path`,
    String.raw`https://\evil.com/path`,
    String.raw`https:\\evil.com/path`,
    String.raw`https:/\evil.com/path`,
    String.raw`https:///trusted.com\@evil.com/path`,
  ])('returns null for a backslash or malformed authority in %s', href => {
    expect(formatLinkHost(href)).toBeNull();
  });

  it('allows backslashes after the authority ends', () => {
    expect(formatLinkHost(String.raw`https://example.com/a\b?q=c\d#e\f`)).toBe('example.com');
  });

  it('drops one trailing root dot but still rejects empty labels', () => {
    expect(formatLinkHost('https://example.com./path')).toBe('example.com');
    expect(formatLinkHost('https://example.com\u3002/path')).toBe('example.com');
    expect(formatLinkHost('https://example.com../path')).toBeNull();
  });

  it('maps Greek capital sigma as UTS #46 instead of JS final sigma', () => {
    expect(formatLinkHost('https://example.\u039F\u03A3/path')).toBe('example.xn--0xai');
    expect(formatLinkHost('https://example.\u03BF\u03C2/path')).toBe('example.xn--0xag');
  });

  const documentationIpv4 = ['192', '0', '2', '1'].join('.');

  it.each([`https://[${documentationIpv4}::]/path`, `https://[${documentationIpv4}::1]/path`])(
    'rejects an embedded IPv4 address before :: in %s',
    href => {
      expect(formatLinkHost(href)).toBeNull();
    }
  );

  it('accepts an embedded IPv4 address only as the final IPv6 tail', () => {
    expect(formatLinkHost(`https://[::ffff:${documentationIpv4}]/path`)).toBe('[::ffff:c000:201]');
    expect(formatLinkHost(`https://[::${documentationIpv4}]/path`)).toBe('[::c000:201]');
  });

  it('rejects DNS labels longer than 63 bytes and hosts longer than 253 bytes', () => {
    const label63 = 'a'.repeat(63);
    const maxHostname = [label63, label63, label63, 'a'.repeat(61)].join('.');
    expect(formatLinkHost(`https://${label63}.com/path`)).toBe(`${label63}.com`);
    expect(formatLinkHost(`https://${maxHostname}/path`)).toBe(maxHostname);
    expect(formatLinkHost(`https://${maxHostname}a/path`)).toBeNull();
    expect(formatLinkHost(`https://${'a'.repeat(64)}.com/path`)).toBeNull();
    expect(formatLinkHost(`https://${'ü'.repeat(58)}.com/path`)).toBeNull();
  });
});

describe('confirmAndOpenMarkdownLink', () => {
  it('shows the host Alert with Cancel, Open, and Trust this host in order', () => {
    confirmAndOpenMarkdownLink('https://example.com/path', { label: 'link' });

    expect(alert).toHaveBeenCalledTimes(1);
    const [title, message, buttons] = alert.mock.calls[0] as AlertCall;
    expect(title).toBe('Open external link?');
    expect(message).toBe('This link opens example.com in your browser.');
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toMatchObject({ text: 'Cancel', style: 'cancel' });
    expect(buttons[1]?.text).toBe('Open');
    expect(buttons[2]?.text).toBe('Trust this host');
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('opens without trusting when the user picks Open', () => {
    confirmAndOpenMarkdownLink('https://example.com/path', { label: 'link' });

    const buttons = (alert.mock.calls[0] as AlertCall)[2];
    buttons[1]?.onPress?.();

    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/path', {
      label: 'link',
      retryOnError: true,
    });
    expect(trustHost).not.toHaveBeenCalled();
    expect(isTrustedHost('example.com')).toBe(false);
  });

  it('trusts the host and opens when the user picks Trust this host', () => {
    confirmAndOpenMarkdownLink('https://example.com/path', { label: 'link' });

    const buttons = (alert.mock.calls[0] as AlertCall)[2];
    buttons[2]?.onPress?.();

    expect(trustHost).toHaveBeenCalledWith('example.com');
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/path', {
      label: 'link',
      retryOnError: true,
    });
  });

  it('skips the Alert and opens directly once the host is trusted', () => {
    confirmAndOpenMarkdownLink('https://example.com/path', { label: 'link' });
    const buttons = (alert.mock.calls[0] as AlertCall)[2];
    buttons[2]?.onPress?.();

    alert.mockClear();
    openExternalUrl.mockClear();
    confirmAndOpenMarkdownLink('https://example.com/path', { label: 'link' });

    expect(alert).not.toHaveBeenCalled();
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/path', {
      label: 'link',
      retryOnError: true,
    });
  });

  it('still shows the Alert while the store has not loaded', () => {
    // Host is trusted in memory, but the store has not finished loading: never
    // skip the confirm before load.
    trustHost('example.com');
    getTrustedHostsHasLoaded.mockReturnValue(false);

    confirmAndOpenMarkdownLink('https://example.com/path', { label: 'link' });

    expect(alert).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('toasts for an invalid HTTP(S) href and never opens', () => {
    confirmAndOpenMarkdownLink('https://', { label: 'link' });

    expect(toastError).toHaveBeenCalledWith("This link can't be opened.");
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it('rejects an overflowing IPv4 spelling instead of trusting it as a name', () => {
    confirmAndOpenMarkdownLink('https://0x100000000/path', { label: 'link' });

    expect(toastError).toHaveBeenCalledWith("This link can't be opened.");
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it.each([
    'https://ex\u200Bample.com/path',
    'https://ex\u202Eample.com/path',
    'https://ex\uFEFFample.com/path',
    'https://a\u200Cb.com/path',
    'https://a\u200Db.com/path',
    'https://\u2488\u2489\u248A/path',
    'https://\u2488com/path',
    'https://a\u2044b.com/path',
    'https://a\u06DDb.com/path',
    'https://./path',
    'https://example..com/path',
    'https://xn--a.com/path',
    'https://xn---.com/path',
  ])('rejects a disallowed IDNA host in %s even when the rewritten host is trusted', href => {
    trusted.add('example.com');

    confirmAndOpenMarkdownLink(href, { label: 'link' });

    expect(toastError).toHaveBeenCalledWith("This link can't be opened.");
    expect(alert).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it.each([
    String.raw`https://trusted.com\@evil.com/path`,
    String.raw`https:///trusted.com\@evil.com/path`,
  ])('rejects the ambiguous authority in %s even when the parsed host is trusted', href => {
    trusted.add('trusted.com');
    trusted.add('example.com');

    confirmAndOpenMarkdownLink(href, { label: 'link' });

    expect(toastError).toHaveBeenCalledWith("This link can't be opened.");
    expect(alert).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('ignores a URL polyfill whose hostname reads across the path @', () => {
    class PolyfilledUrl {
      readonly hostname = 'example.test';
      readonly port = '';
      readonly href = 'https://example.test/path';
      readonly protocol = 'https:';
    }
    vi.stubGlobal('URL', PolyfilledUrl);
    try {
      expect(formatLinkHost('https://attacker.com/x@example.test/path')).toBe('attacker.com');

      confirmAndOpenMarkdownLink('https://attacker.com/x@example.test/path', { label: 'link' });

      const [, message, buttons] = alert.mock.calls[0] as AlertCall;
      expect(message).toBe('This link opens attacker.com in your browser.');
      buttons[2]?.onPress?.();
      expect(trustHost).toHaveBeenCalledWith('attacker.com');
      expect(openExternalUrl).toHaveBeenCalledWith('https://attacker.com/x@example.test/path', {
        label: 'link',
        retryOnError: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('canonicalizes HTTP(S) hosts without the URL polyfill', () => {
    function UnusableUrl(): never {
      throw new Error('URL polyfill must not parse HTTP(S) links');
    }
    vi.stubGlobal('URL', UnusableUrl);
    try {
      expect(formatLinkHost('https://аpple.com/p')).toBe('xn--pple-43d.com');
      expect(formatLinkHost('https://example。com/p')).toBe('example.com');
      expect(formatLinkHost('https://2130706433/p')).toBe('127.0.0.1');
      expect(formatLinkHost('https://0x7f.1/p')).toBe('127.0.0.1');
      expect(formatLinkHost('https://[2001:0DB8:0:0:0:0:0:1]:8443/p')).toBe('[2001:db8::1]:8443');

      confirmAndOpenMarkdownLink('https://Example.COM:443/path#section', { label: 'link' });

      expect(alert.mock.calls[0]?.[1]).toBe('This link opens example.com in your browser.');
      (alert.mock.calls[0] as AlertCall)[2][1]?.onPress?.();
      expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/path#section', {
        label: 'link',
        retryOnError: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens the canonicalized href whose host was confirmed', () => {
    confirmAndOpenMarkdownLink('https://Example.COM:443/path#section', { label: 'link' });
    const buttons = (alert.mock.calls[0] as AlertCall)[2];
    expect(alert.mock.calls[0]?.[1]).toBe('This link opens example.com in your browser.');

    buttons[1]?.onPress?.();

    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/path#section', {
      label: 'link',
      retryOnError: true,
    });
  });

  it('opens a non-HTTP(S) scheme without showing the Alert', () => {
    confirmAndOpenMarkdownLink('mailto:user@example.test', { label: 'link' });

    expect(openExternalUrl).toHaveBeenCalledWith('mailto:user@example.test', { label: 'link' });
    expect(alert).not.toHaveBeenCalled();
  });

  it('confirms a leading-zero default port by the canonical host key', () => {
    trusted.add('example.com');

    confirmAndOpenMarkdownLink('https://example.com:0443/path', { label: 'link' });

    expect(alert).not.toHaveBeenCalled();
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/path', {
      label: 'link',
      retryOnError: true,
    });
  });

  it('shows and trusts the canonical host of an IDNA or numeric host', () => {
    confirmAndOpenMarkdownLink('https://аpple.com/path', { label: 'link' });

    const [, message, buttons] = alert.mock.calls[0] as AlertCall;
    expect(message).toBe('This link opens xn--pple-43d.com in your browser.');
    buttons[2]?.onPress?.();

    expect(trustHost).toHaveBeenCalledWith('xn--pple-43d.com');
    expect(openExternalUrl).toHaveBeenCalledWith('https://xn--pple-43d.com/path', {
      label: 'link',
      retryOnError: true,
    });
  });
});

describe('confirmAndOpenViewLink', () => {
  it('asks before it opens, even for a trusted host, and asks once at a time', () => {
    trusted.add('example.com');

    confirmAndOpenViewLink('https://example.com/path');
    confirmAndOpenViewLink('https://example.com/other');

    expect(alert).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).not.toHaveBeenCalled();
    const [, message, buttons] = alert.mock.calls[0] as AlertCall;
    expect(message).toBe('This link opens example.com in your browser.');

    buttons[1]?.onPress?.();
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/path', {
      retryOnError: true,
    });
  });

  it('asks again after the person cancels', () => {
    confirmAndOpenViewLink('https://example.com/path');
    (alert.mock.calls[0] as AlertCall)[2][0]?.onPress?.();
    confirmAndOpenViewLink('https://example.com/path');

    expect(alert).toHaveBeenCalledTimes(2);
    expect(openExternalUrl).not.toHaveBeenCalled();
    (alert.mock.calls[1] as AlertCall)[2][0]?.onPress?.();
  });

  it.each(['http://example.com', 'tel:+15550100', 'kiloapp://settings', 'https://'])(
    'refuses %s without asking',
    href => {
      confirmAndOpenViewLink(href);

      expect(alert).not.toHaveBeenCalled();
      expect(openExternalUrl).not.toHaveBeenCalled();
      expect(toastError).toHaveBeenCalledOnce();
    }
  );

  it.each([
    String.raw`https://trusted.com\@evil.com/path`,
    String.raw`https:///trusted.com\@evil.com/path`,
  ])('refuses the ambiguous authority in %s without asking', href => {
    confirmAndOpenViewLink(href);

    expect(alert).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledOnce();
  });
});
