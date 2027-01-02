import { describe, expect, it } from 'vitest';
import {
  applyPreviewUpstreamHeaders,
  previewUpstreamHost,
  previewUpstreamOrigin,
  previewUpstreamUrl,
} from './preview-upstream.js';

const LOOPBACK_HOSTNAME = 'localhost';
const PORT = 5173;
const EXPECTED_HOST = `${LOOPBACK_HOSTNAME}:${PORT}`;
const EXPECTED_ORIGIN = `http://${LOOPBACK_HOSTNAME}:${PORT}`;

describe('preview upstream loopback contract', () => {
  it('formats the loopback host, origin, and URL', () => {
    expect(previewUpstreamHost(PORT)).toBe(EXPECTED_HOST);
    expect(previewUpstreamOrigin(PORT)).toBe(EXPECTED_ORIGIN);
    expect(previewUpstreamUrl('/app/', '?q=1', PORT)).toBe(`${EXPECTED_ORIGIN}/app/?q=1`);
  });

  it('rewrites Origin unconditionally in always mode', () => {
    const headers = new Headers({ Origin: 'https://preview.example', Host: 'preview.example' });
    applyPreviewUpstreamHeaders(headers, PORT, 'always');
    expect(headers.get('host')).toBe(EXPECTED_HOST);
    expect(headers.get('origin')).toBe(EXPECTED_ORIGIN);

    const absent = new Headers();
    applyPreviewUpstreamHeaders(absent, PORT, 'always');
    expect(absent.get('origin')).toBe(EXPECTED_ORIGIN);
  });

  it('only rewrites Origin when present in if-present mode', () => {
    const withOrigin = new Headers({ Origin: 'https://preview.example' });
    applyPreviewUpstreamHeaders(withOrigin, PORT, 'if-present');
    expect(withOrigin.get('host')).toBe(EXPECTED_HOST);
    expect(withOrigin.get('origin')).toBe(EXPECTED_ORIGIN);

    const absent = new Headers();
    applyPreviewUpstreamHeaders(absent, PORT, 'if-present');
    expect(absent.get('host')).toBe(EXPECTED_HOST);
    expect(absent.get('origin')).toBeNull();
  });
});
