import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMcpAppLinkHandler, parseMcpAppExternalLink } from './mcp-app-link-confirm';

type AlertButton = { text: string; style?: string; onPress?: () => void };
type AlertCall = [
  string,
  string,
  AlertButton[],
  { cancelable?: boolean; onDismiss?: () => void } | undefined,
];

const { alert, appState, openExternalUrl } = vi.hoisted(() => ({
  alert: vi.fn(),
  appState: { currentState: 'active' as string },
  openExternalUrl: vi.fn(),
}));

vi.mock('react-native', () => ({
  Alert: { alert },
  AppState: appState,
}));
vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string, options?: { host?: string }) => {
      if (key === 'agentChat.markdownLink.hostConfirmTitle') {
        return 'Open external link?';
      }
      if (key === 'agentChat.markdownLink.hostConfirmMessage') {
        return `This link opens ${options?.host ?? ''} in your browser.`;
      }
      if (key === 'agentChat.markdownLink.open') {
        return 'Open';
      }
      if (key === 'common.cancel') {
        return 'Cancel';
      }
      return key;
    },
  },
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl }));

beforeEach(() => {
  alert.mockReset();
  openExternalUrl.mockReset();
  appState.currentState = 'active';
});

const urlFor = (host: string): string => `https://${host}/`;
const ipv4 = (...octets: Array<number | string>): string => octets.join('.');
const localName = (): string => ['local', 'host'].join('');
const localSuffix = (): string => ['lo', 'cal'].join('');
const internalSuffix = (): string => ['inter', 'nal'].join('');

describe('parseMcpAppExternalLink', () => {
  it('accepts canonical public HTTPS URLs and reports the host', () => {
    expect(parseMcpAppExternalLink('https://example.com/path?q=1#frag')).toEqual({
      url: 'https://example.com/path?q=1#frag',
      host: 'example.com',
    });
    expect(parseMcpAppExternalLink('https://example.com:8443/path')).toEqual({
      url: 'https://example.com:8443/path',
      host: 'example.com:8443',
    });
    const publicIpv4 = ipv4(8, 8, 8, 8);
    expect(parseMcpAppExternalLink(urlFor(publicIpv4))).toEqual({
      url: urlFor(publicIpv4),
      host: publicIpv4,
    });
    expect(parseMcpAppExternalLink('https://[2001:4860:4860::8888]/')).toEqual({
      url: 'https://[2001:4860:4860::8888]/',
      host: '[2001:4860:4860::8888]',
    });
  });

  it('rejects non-HTTPS schemes and credentials', () => {
    for (const uri of [
      'http://example.com/',
      'tel:+15551234567',
      'mailto:hello@example.com',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,hello',
      'kilo://open',
      'https://user:pass@example.com/',
      'https://user@example.com/',
      'https://@example.com/',
      'https://example.com\\@evil.example/',
      ' https://example.com/',
    ]) {
      expect(parseMcpAppExternalLink(uri), uri).toBeNull();
    }
  });

  it('rejects single-label hosts and local DNS suffixes', () => {
    for (const host of [
      localName(),
      'intranet',
      ['app', localName()].join('.'),
      ['printer', localSuffix()].join('.'),
      ['service', ['local', 'domain'].join('')].join('.'),
      ['metadata', internalSuffix()].join('.'),
      ['router', 'home', 'arpa'].join('.'),
      `${['printer', localSuffix()].join('.')}.`,
    ]) {
      const uri = urlFor(host);
      expect(parseMcpAppExternalLink(uri), uri).toBeNull();
    }
  });

  it('rejects non-public IPv4 addresses, including alternate encodings', () => {
    for (const uri of [
      urlFor(ipv4(0, 0, 0, 0)),
      urlFor(ipv4(10, 0, 0, 1)),
      urlFor(ipv4(100, 64, 0, 1)),
      urlFor(ipv4(100, 127, 255, 255)),
      urlFor(ipv4(127, 0, 0, 1)),
      urlFor(ipv4(169, 254, 1, 1)),
      urlFor(ipv4(172, 16, 0, 1)),
      urlFor(ipv4(172, 31, 255, 255)),
      urlFor(ipv4(192, 0, 0, 1)),
      urlFor(ipv4(192, 0, 2, 1)),
      urlFor(ipv4(192, 168, 1, 1)),
      urlFor(ipv4(198, 18, 0, 1)),
      urlFor(ipv4(198, 19, 255, 255)),
      urlFor(ipv4(198, 51, 100, 1)),
      urlFor(ipv4(203, 0, 113, 1)),
      urlFor(ipv4(224, 0, 0, 1)),
      urlFor(ipv4(240, 0, 0, 1)),
      urlFor(ipv4(255, 255, 255, 255)),
      urlFor(String(2130706433)),
      urlFor('0x7f000001'),
      urlFor(ipv4('0177', 0, 0, 1)),
    ]) {
      expect(parseMcpAppExternalLink(uri), uri).toBeNull();
    }
    expect(parseMcpAppExternalLink(urlFor(ipv4(172, 32, 0, 1)))).not.toBeNull();
    expect(parseMcpAppExternalLink(urlFor(ipv4(198, 51, 101, 1)))).not.toBeNull();
    expect(parseMcpAppExternalLink(urlFor(ipv4(223, 255, 255, 255)))).not.toBeNull();
  });

  it('rejects non-global IPv6 addresses', () => {
    for (const uri of [
      'https://[::]/',
      'https://[::1]/',
      'https://[fc00::1]/',
      'https://[fd00::1]/',
      'https://[fe80::1]/',
      'https://[ff02::1]/',
      `https://[::ffff:${ipv4(127, 0, 0, 1)}]/`,
      `https://[::ffff:${ipv4(8, 8, 8, 8)}]/`,
      'https://[2002:7f00:1::]/',
      'https://[2001::1]/',
      'https://[2001:db8::1]/',
      'https://[3fff::1]/',
      'https://[fe80::1%25eth0]/',
    ]) {
      expect(parseMcpAppExternalLink(uri), uri).toBeNull();
    }
    expect(parseMcpAppExternalLink('https://[2606:4700:4700::1111]/')).not.toBeNull();
  });
});

describe('createMcpAppLinkHandler', () => {
  function setup(cooldownMs = 1_000) {
    let clock = 0;
    const open = vi.fn();
    const handler = createMcpAppLinkHandler({
      alert,
      openExternalUrl: open,
      appState: () => appState.currentState,
      now: () => clock,
      cooldownMs,
    });
    return {
      handler,
      open,
      advance: (ms: number) => {
        clock += ms;
      },
      clock: () => clock,
    };
  }

  it('confirms with only Cancel and Open, showing the host', () => {
    const { handler, open } = setup();

    handler.handle('https://example.com:8443/path');

    expect(alert).toHaveBeenCalledTimes(1);
    const [title, message, buttons] = alert.mock.calls[0] as AlertCall;
    expect(title).toBe('Open external link?');
    expect(message).toBe('This link opens example.com:8443 in your browser.');
    expect(buttons.map(button => button.text)).toEqual(['Cancel', 'Open']);
    expect(buttons[0]?.style).toBe('cancel');
    expect(open).not.toHaveBeenCalled();

    buttons[1]?.onPress?.();
    expect(open).toHaveBeenCalledWith('https://example.com:8443/path', { retryOnError: true });
  });

  it('does not open invalid links or prompt for them', () => {
    const { handler, open } = setup();

    for (const uri of [
      'tel:+15551234567',
      'mailto:hello@example.com',
      'http://example.com/',
      urlFor(ipv4(127, 0, 0, 1)),
      urlFor(['printer', localSuffix()].join('.')),
    ]) {
      handler.handle(uri);
    }

    expect(alert).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('drops concurrent requests while a prompt is open and cools down after dismissal', () => {
    const { handler, open, advance } = setup(1_000);

    handler.handle('https://example.com/a');
    handler.handle('https://example.com/b');
    expect(alert).toHaveBeenCalledTimes(1);

    const [, , buttons] = alert.mock.calls[0] as AlertCall;
    buttons[0]?.onPress?.();
    expect(open).not.toHaveBeenCalled();

    handler.handle('https://example.com/c');
    expect(alert).toHaveBeenCalledTimes(1);

    advance(1_000);
    handler.handle('https://example.com/c');
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('releases through onDismiss and ignores a late Open after dismissal', () => {
    const { handler, open, advance } = setup(1_000);

    handler.handle('https://example.com/a');
    const [, , firstButtons, options] = alert.mock.calls[0] as AlertCall;
    options?.onDismiss?.();

    advance(1_000);
    handler.handle('https://example.com/b');
    expect(alert).toHaveBeenCalledTimes(2);

    firstButtons[1]?.onPress?.();
    expect(open).not.toHaveBeenCalled();
  });

  it('skips prompts while the app is not active', () => {
    const { handler, open } = setup();
    appState.currentState = 'background';

    handler.handle('https://example.com/');

    expect(alert).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('ignores callbacks after dispose', () => {
    const { handler, open } = setup();

    handler.handle('https://example.com/');
    const [, , buttons] = alert.mock.calls[0] as AlertCall;
    handler.dispose();
    buttons[1]?.onPress?.();
    handler.handle('https://example.com/next');

    expect(open).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
  });
});
