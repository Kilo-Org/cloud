import { describe, expect, it } from 'vitest';
import { isTrustedExtensionSender } from './extension-sender';

const EXTENSION_ID = 'kilo-test-extension-id';
// Firefox reports its per-profile extension host in `origin`/`url`; it is not `runtime.id`.
const FIREFOX_HOST = '3b4e7f92-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const CHROME_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const CHROME_PAGE = `${CHROME_ORIGIN}/sidepanel.html`;
const FIREFOX_ORIGIN = `moz-extension://${FIREFOX_HOST}`;
const FIREFOX_PAGE = `${FIREFOX_ORIGIN}/sidepanel.html`;

describe('trusted extension sender validation', () => {
  it('accepts a Chrome extension page identified by pathless origin, url, or both', () => {
    expect(
      isTrustedExtensionSender({ id: EXTENSION_ID, origin: CHROME_ORIGIN }, EXTENSION_ID)
    ).toBe(true);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE }, EXTENSION_ID)).toBe(
      true
    );
    expect(
      isTrustedExtensionSender(
        { id: EXTENSION_ID, origin: CHROME_ORIGIN, url: CHROME_PAGE },
        EXTENSION_ID
      )
    ).toBe(true);
  });

  it('accepts a Firefox extension page whose moz-extension host differs from the runtime id', () => {
    expect(
      isTrustedExtensionSender({ id: EXTENSION_ID, origin: FIREFOX_ORIGIN }, EXTENSION_ID)
    ).toBe(true);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: FIREFOX_PAGE }, EXTENSION_ID)).toBe(
      true
    );
    expect(
      isTrustedExtensionSender(
        { id: EXTENSION_ID, origin: FIREFOX_ORIGIN, url: FIREFOX_PAGE },
        EXTENSION_ID
      )
    ).toBe(true);
  });

  it('rejects a content-script sender whose origin or url is a web page', () => {
    expect(
      isTrustedExtensionSender({ id: EXTENSION_ID, origin: 'https://evil.example' }, EXTENSION_ID)
    ).toBe(false);
    expect(
      isTrustedExtensionSender({ id: EXTENSION_ID, url: 'https://evil.example' }, EXTENSION_ID)
    ).toBe(false);
  });

  it('rejects a sender with a contradictory non-extension location alongside an extension one', () => {
    expect(
      isTrustedExtensionSender(
        { id: EXTENSION_ID, origin: 'https://evil.example', url: CHROME_PAGE },
        EXTENSION_ID
      )
    ).toBe(false);
    expect(
      isTrustedExtensionSender(
        { id: EXTENSION_ID, origin: CHROME_ORIGIN, url: 'https://evil.example' },
        EXTENSION_ID
      )
    ).toBe(false);
  });

  it('rejects foreign extensions and senders without an extension location', () => {
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE }, 'other-id')).toBe(
      false
    );
    expect(isTrustedExtensionSender({ url: CHROME_PAGE }, EXTENSION_ID)).toBe(false);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID }, EXTENSION_ID)).toBe(false);
  });

  it('rejects malformed senders and missing runtime ids', () => {
    expect(isTrustedExtensionSender(null, EXTENSION_ID)).toBe(false);
    expect(isTrustedExtensionSender('sender', EXTENSION_ID)).toBe(false);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE })).toBe(false);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE }, '')).toBe(false);
  });
});
