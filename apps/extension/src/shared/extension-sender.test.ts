import { describe, expect, it } from 'vitest';
import { isTrustedExtensionSender } from './extension-sender';

const EXTENSION_ID = 'kilo-test-extension-id';
const CHROME_PAGE = `chrome-extension://${EXTENSION_ID}/sidepanel.html`;
const FIREFOX_PAGE = `moz-extension://${EXTENSION_ID}/sidepanel.html`;

describe('isTrustedExtensionSender', () => {
  it('accepts a Chrome extension page identified by origin or url', () => {
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, origin: CHROME_PAGE }, EXTENSION_ID)).toBe(
      true
    );
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE }, EXTENSION_ID)).toBe(
      true
    );
  });

  it('accepts a Firefox extension page identified by origin or url', () => {
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, origin: FIREFOX_PAGE }, EXTENSION_ID)).toBe(
      true
    );
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: FIREFOX_PAGE }, EXTENSION_ID)).toBe(
      true
    );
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
        { id: EXTENSION_ID, origin: CHROME_PAGE, url: 'https://evil.example' },
        EXTENSION_ID
      )
    ).toBe(false);
  });

  it('rejects foreign extensions, missing ids, and malformed senders', () => {
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE }, 'other-id')).toBe(
      false
    );
    expect(isTrustedExtensionSender({ url: CHROME_PAGE }, EXTENSION_ID)).toBe(false);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID }, EXTENSION_ID)).toBe(false);
    expect(isTrustedExtensionSender(null, EXTENSION_ID)).toBe(false);
    expect(isTrustedExtensionSender('sender', EXTENSION_ID)).toBe(false);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE }, undefined)).toBe(false);
    expect(isTrustedExtensionSender({ id: EXTENSION_ID, url: CHROME_PAGE }, '')).toBe(false);
  });
});
