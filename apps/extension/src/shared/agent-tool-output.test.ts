import { describe, expect, it } from 'vitest';
import { isKiloBrowserToolCallName } from './agent-conversation';
import {
  getViewportScreenshotDataUrl,
  isPersistedScreenshotStub,
  isViewportScreenshotValue,
  KILO_BROWSER_TAKE_SCREENSHOT_TOOL_NAME,
  persistedScreenshotStubSchema,
  viewportScreenshotResultSchema,
} from './agent-tool-output';
import { KILO_BROWSER_TOOL_NAMES, toKiloBrowserToolName } from './browser-tool-contract';

describe('agent tool output helpers', () => {
  it('derives the screenshot tool name from the generated browser tool contract', () => {
    expect(KILO_BROWSER_TAKE_SCREENSHOT_TOOL_NAME).toBe(
      toKiloBrowserToolName('browser_take_screenshot')
    );
    expect(KILO_BROWSER_TAKE_SCREENSHOT_TOOL_NAME).toBe('kilo_browser_take_screenshot');
    expect(KILO_BROWSER_TOOL_NAMES).toContain(KILO_BROWSER_TAKE_SCREENSHOT_TOOL_NAME);
    expect(isKiloBrowserToolCallName(KILO_BROWSER_TAKE_SCREENSHOT_TOOL_NAME)).toBe(true);
  });

  it('returns the captured screenshot image for every browser_take_screenshot image type', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const jpeg = 'data:image/jpeg;base64,/9j/';
    const webp = 'data:image/webp;base64,UklGRg==';

    expect(
      getViewportScreenshotDataUrl('kilo_browser_take_screenshot', {
        dataUrl: png,
        mediaType: 'image/png',
      })
    ).toBe(png);
    expect(
      getViewportScreenshotDataUrl('kilo_browser_take_screenshot', {
        dataUrl: jpeg,
        mediaType: 'image/jpeg',
      })
    ).toBe(jpeg);
    expect(
      getViewportScreenshotDataUrl('kilo_browser_take_screenshot', {
        dataUrl: webp,
        mediaType: 'image/webp',
      })
    ).toBe(webp);
    expect(getViewportScreenshotDataUrl('kilo_browser_snapshot', { dataUrl: png })).toBeUndefined();
    expect(
      getViewportScreenshotDataUrl('kilo_browser_take_screenshot', {
        dataUrl: 'data:text/plain;base64,aGk=',
        mediaType: 'text/plain',
      })
    ).toBeUndefined();
  });

  it('rejects non-allowlisted media types and non-base64 data URLs', () => {
    expect(
      isViewportScreenshotValue({
        dataUrl: 'data:image/gif;base64,R0lGODlh',
        mediaType: 'image/gif',
      })
    ).toBe(false);
    expect(
      isViewportScreenshotValue({
        dataUrl: 'data:image/png,not-base64',
        mediaType: 'image/png',
      })
    ).toBe(false);
    expect(
      isViewportScreenshotValue({
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        mediaType: 'image/gif',
      })
    ).toBe(false);
  });

  it('preserves extra properties on loose screenshot schemas', () => {
    const result = viewportScreenshotResultSchema.parse({
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      devicePixelRatio: 2,
      height: 600,
      mediaType: 'image/png',
      note: 'captured',
      width: 800,
    });
    expect(result).toMatchObject({ devicePixelRatio: 2, height: 600, width: 800 });

    const stub = persistedScreenshotStubSchema.parse({
      extra: true,
      mediaType: 'image/webp',
      note: 'omitted',
    });
    expect(stub).toMatchObject({ extra: true });
  });

  it('rejects persisted stubs carrying a dataUrl key or invalid media type', () => {
    expect(isPersistedScreenshotStub({ mediaType: 'image/png', note: 'n' })).toBe(true);
    expect(
      isPersistedScreenshotStub({ dataUrl: undefined, mediaType: 'image/png', note: 'n' })
    ).toBe(false);
    expect(isPersistedScreenshotStub({ mediaType: 'image/gif', note: 'n' })).toBe(false);
  });
});
