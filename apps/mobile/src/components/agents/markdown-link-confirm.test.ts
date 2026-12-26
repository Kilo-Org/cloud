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
    expect(formatLinkHost('https://attacker.com/x@example.test/p')).toBe('attacker.com');
  });

  it('returns null for an unparseable value', () => {
    expect(formatLinkHost('not a url')).toBeNull();
    expect(formatLinkHost('https://')).toBeNull();
  });

  it('keys the same canonical host that the browser opens', () => {
    expect(formatLinkHost('https://аpple.com/p')).toBe('xn--pple-43d.com');
    expect(formatLinkHost('https://example。com/p')).toBe('example.com');
    expect(formatLinkHost('https://2130706433/p')).toBe('127.0.0.1');
    expect(formatLinkHost('https://0x7f.1/p')).toBe('127.0.0.1');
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
