import { DEFAULT_EDITOR, EDITOR_OPTIONS } from '@/lib/editorOptions';
import { buildOpenInEditorUrl } from '@/app/share/[shareId]/open-in-editor-url';
import { sanitizePostHogEvent } from './posthog-event-sanitizer';

const SENTINEL = 'sentinel.share.capability.7f3a9c';
const SHARE_URL = `https://app.kilo.ai/s/${SENTINEL}`;
const LEGACY_SHARE_URL = `https://app.kilo.ai/share/${SENTINEL}`;

function autocaptureEvent(href: string) {
  return {
    uuid: 'test-event',
    event: '$autocapture',
    properties: {
      $event_type: 'click',
      $current_url: `${SHARE_URL}?utm_source=copy`,
      $pathname: `/s/${SENTINEL}`,
      $referrer: `${SHARE_URL}?utm_source=copy`,
      $referring_domain: 'app.kilo.ai',
      $initial_current_url: SHARE_URL,
      $initial_pathname: `/s/${SENTINEL}`,
      $initial_referrer: SHARE_URL,
      $session_entry_url: SHARE_URL,
      $session_entry_pathname: `/s/${SENTINEL}`,
      $session_entry_referrer: SHARE_URL,
      $prev_pageview_pathname: `/s/${SENTINEL}`,
      $external_click_url: href,
      $el_text: `Open in editor: ${href}`,
      $elements_chain: `a:attr__href="${href}"`,
      $elements: [
        {
          tag_name: 'a',
          $el_text: `Open in editor: ${href}`,
          attr__href: href,
          attributes: { attr__href: href, attr__class: 'inline-flex items-center gap-2' },
        },
      ],
    },
  };
}

describe('sanitizePostHogEvent', () => {
  it('removes a share capability from autocapture payloads using the real editor href', () => {
    const editorHref = buildOpenInEditorUrl(DEFAULT_EDITOR, SENTINEL, `/s/${SENTINEL}`);
    expect(editorHref).toBe(`vscode://kilocode.kilo-code/kilocode/s/${SENTINEL}`);
    const sanitized = sanitizePostHogEvent(autocaptureEvent(editorHref));

    expect(JSON.stringify(sanitized)).not.toContain(SENTINEL);
    expect(sanitized.properties.$current_url).toBe(
      'https://app.kilo.ai/s/:share_token?utm_source=copy'
    );
    expect(sanitized.properties.$pathname).toBe('/s/:share_token');
    expect(sanitized.properties.$referrer).toBe(
      'https://app.kilo.ai/s/:share_token?utm_source=copy'
    );
    expect(sanitized.properties.$initial_current_url).toBe('https://app.kilo.ai/s/:share_token');
    expect(sanitized.properties.$session_entry_url).toBe('https://app.kilo.ai/s/:share_token');
    expect(sanitized.properties.$prev_pageview_pathname).toBe('/s/:share_token');
    expect(sanitized.properties.$external_click_url).toBe(
      'vscode://kilocode.kilo-code/kilocode/s/:share_token'
    );
    expect(sanitized.properties.$elements_chain).toBe(
      'a:attr__href="vscode://kilocode.kilo-code/kilocode/s/:share_token"'
    );
    expect(sanitized.properties.$el_text).toBe(
      'Open in editor: vscode://kilocode.kilo-code/kilocode/s/:share_token'
    );
    expect(sanitized.properties.$elements).toEqual([
      {
        tag_name: 'a',
        $el_text: 'Open in editor: vscode://kilocode.kilo-code/kilocode/s/:share_token',
        attr__href: 'vscode://kilocode.kilo-code/kilocode/s/:share_token',
        attributes: {
          attr__href: 'vscode://kilocode.kilo-code/kilocode/s/:share_token',
          attr__class: 'inline-flex items-center gap-2',
        },
      },
    ]);
  });

  it.each(EDITOR_OPTIONS.slice(0, 4))('removes the capability from a $name editor href', editor => {
    const href = buildOpenInEditorUrl(editor, SENTINEL, `/s/${SENTINEL}`);
    const sanitized = sanitizePostHogEvent(autocaptureEvent(href));

    expect(JSON.stringify(sanitized)).not.toContain(SENTINEL);
    expect(sanitized.properties.$elements[0].attr__href).toContain('/s/:share_token');
  });

  it('covers a direct load and pageleave from a share page', () => {
    const directLoad = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageview',
      properties: {
        $current_url: SHARE_URL,
        $pathname: `/s/${SENTINEL}`,
        $referrer: 'https://www.google.com/search?q=kilo',
      },
    });
    expect(JSON.stringify(directLoad)).not.toContain(SENTINEL);

    const pageleave = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageleave',
      properties: {
        $current_url: SHARE_URL,
        $pathname: `/s/${SENTINEL}`,
        $prev_pageview_pathname: `/s/${SENTINEL}`,
      },
    });
    expect(JSON.stringify(pageleave)).not.toContain(SENTINEL);
  });

  it('covers client navigation into a share page', () => {
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageview',
      properties: {
        $current_url: SHARE_URL,
        $pathname: `/s/${SENTINEL}`,
        $referrer: 'https://app.kilo.ai/cloud/sessions',
      },
    });

    expect(JSON.stringify(event)).not.toContain(SENTINEL);
    expect(event.properties.$current_url).toBe('https://app.kilo.ai/s/:share_token');
    expect(event.properties.$pathname).toBe('/s/:share_token');
    expect(event.properties.$referrer).toBe('https://app.kilo.ai/cloud/sessions');
  });

  it('covers client navigation out of a share page', () => {
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageview',
      properties: {
        $current_url: 'https://app.kilo.ai/cloud/sessions?tab=recent',
        $pathname: '/cloud/sessions',
        $referrer: SHARE_URL,
        $prev_pageview_pathname: `/s/${SENTINEL}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(SENTINEL);
    expect(event.properties.$current_url).toBe('https://app.kilo.ai/cloud/sessions?tab=recent');
    expect(event.properties.$pathname).toBe('/cloud/sessions');
    expect(event.properties.$referrer).toBe('https://app.kilo.ai/s/:share_token');
  });

  it('covers legacy share routes', () => {
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageview',
      properties: {
        $current_url: `${LEGACY_SHARE_URL}?utm_source=copy`,
        $pathname: `/share/${SENTINEL}`,
        $referrer: LEGACY_SHARE_URL,
        $elements: [
          {
            attr__href: buildOpenInEditorUrl(DEFAULT_EDITOR, SENTINEL, `/share/${SENTINEL}`),
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(SENTINEL);
    expect(event.properties.$pathname).toBe('/share/:share_id');
    expect(event.properties.$referrer).toBe('https://app.kilo.ai/share/:share_id');
  });

  it('sanitizes person properties and encoded initial person info', () => {
    const encodedUrl = encodeURIComponent(SHARE_URL);
    const jsonInfo = JSON.stringify({ r: SHARE_URL, u: `${SHARE_URL}?utm_source=copy` });
    const encodedJsonInfo = encodeURIComponent(jsonInfo);

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$identify',
      properties: {
        $initial_person_info: { r: SHARE_URL, u: encodedUrl },
      },
      $set: {
        $initial_person_info: jsonInfo,
        $initial_current_url: SHARE_URL,
      },
      $set_once: {
        $initial_current_url: SHARE_URL,
        $initial_pathname: `/s/${SENTINEL}`,
        $initial_referrer: SHARE_URL,
        $initial_person_info: encodedJsonInfo,
      },
    });

    expect(JSON.stringify(event)).not.toContain(SENTINEL);
    expect(event.properties.$initial_person_info).toEqual({
      r: 'https://app.kilo.ai/s/:share_token',
      u: encodeURIComponent('https://app.kilo.ai/s/:share_token'),
    });
    expect(JSON.parse(String(event.$set?.$initial_person_info))).toEqual({
      r: 'https://app.kilo.ai/s/:share_token',
      u: 'https://app.kilo.ai/s/:share_token?utm_source=copy',
    });
    expect(event.$set?.$initial_current_url).toBe('https://app.kilo.ai/s/:share_token');
    expect(event.$set_once?.$initial_current_url).toBe('https://app.kilo.ai/s/:share_token');
    expect(event.$set_once?.$initial_pathname).toBe('/s/:share_token');
    expect(event.$set_once?.$initial_referrer).toBe('https://app.kilo.ai/s/:share_token');
    expect(JSON.parse(decodeURIComponent(String(event.$set_once?.$initial_person_info)))).toEqual({
      r: 'https://app.kilo.ai/s/:share_token',
      u: 'https://app.kilo.ai/s/:share_token?utm_source=copy',
    });
  });

  it('preserves unrelated route events with the existing query sanitization', () => {
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageview',
      properties: {
        $current_url: 'https://app.kilo.ai/credits?tab=usage&email=user%40example.com&token=secret',
        $pathname: '/credits',
        $referrer: 'https://app.kilo.ai/profile?state=secret&foo=bar',
        $elements: [
          {
            tag_name: 'a',
            attr__href: 'https://app.kilo.ai/cloud/sessions?email=user%40example.com',
          },
        ],
      },
    });

    expect(event.properties.$current_url).toBe('https://app.kilo.ai/credits?tab=usage');
    expect(event.properties.$pathname).toBe('/credits');
    expect(event.properties.$referrer).toBe('https://app.kilo.ai/profile?foo=bar');
    expect(event.properties.$elements[0].attr__href).toBe('https://app.kilo.ai/cloud/sessions');
  });

  it('redacts repository filter canaries from pageview, element, and person payloads', () => {
    const repoCanary = 'canary-private-repo-marker-2b7e9a';
    const url = `https://app.kilo.ai/organizations/acme/security/audit-report?repoFullName=${repoCanary}&tab=findings`;
    const sanitizedUrl =
      'https://app.kilo.ai/organizations/acme/security/audit-report?tab=findings';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageview',
      properties: {
        $current_url: url,
        $pathname: '/organizations/acme/security/audit-report',
        $referrer: url,
        $session_entry_url: url,
        $el_text: `Open report: ${url}`,
        $elements: [
          {
            tag_name: 'a',
            $el_text: `Open report: ${url}`,
            attr__href: url,
            attributes: { attr__href: url },
          },
        ],
        $initial_person_info: { r: url, u: encodeURIComponent(url) },
      },
      $set: {
        $initial_person_info: JSON.stringify({ r: url, u: url }),
        $initial_current_url: url,
      },
      $set_once: {
        $initial_current_url: url,
        $initial_person_info: encodeURIComponent(JSON.stringify({ r: url, u: url })),
      },
    });

    expect(JSON.stringify(event)).not.toContain(repoCanary);
    expect(event.properties.$current_url).toBe(sanitizedUrl);
    expect(event.properties.$referrer).toBe(sanitizedUrl);
    expect(event.properties.$session_entry_url).toBe(sanitizedUrl);
    expect(event.properties.$el_text).toBe(`Open report: ${sanitizedUrl}`);
    expect(event.properties.$elements[0].attr__href).toBe(sanitizedUrl);
    expect(event.properties.$elements[0].attributes.attr__href).toBe(sanitizedUrl);
    expect(event.properties.$initial_person_info).toEqual({
      r: sanitizedUrl,
      u: encodeURIComponent(sanitizedUrl),
    });
  });

  it('redacts audit log actor email and search filters from pageview payloads', () => {
    const actorEmail = 'canary.actor@example.invalid';
    const fuzzySearch = 'canary-search-marker-4b2f';
    const url = `https://app.kilo.ai/organizations/acme/audit-logs?${new URLSearchParams({
      action: 'session.create',
      actorEmail,
      fuzzySearch,
      startTime: '2026-01-01T00:00:00.000Z',
    }).toString()}`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$pageview',
      properties: {
        $current_url: url,
        $pathname: '/organizations/acme/audit-logs',
        $referrer: url,
        $elements: [{ tag_name: 'a', attr__href: url }],
      },
    });

    expect(JSON.stringify(event)).not.toContain(actorEmail);
    expect(JSON.stringify(event)).not.toContain(fuzzySearch);
    expect(event.properties.$current_url).toBe(
      'https://app.kilo.ai/organizations/acme/audit-logs?action=session.create&startTime=2026-01-01T00%3A00%3A00.000Z'
    );
    expect(event.properties.$referrer).toBe(event.properties.$current_url);
    expect(event.properties.$elements[0].attr__href).toBe(event.properties.$current_url);
  });

  it('scrubs sensitive query parameters from embedded URLs in element text fields', () => {
    const canaryEmail = 'canary.pii.marker@example.test';
    const canarySecret = 'canary-secret-marker-7f3a9c';
    const absoluteUrl = `https://app.kilo.ai/cloud/sessions?tab=recent&EMAIL=${encodeURIComponent(
      canaryEmail
    )}&token=${canarySecret}&utm_source=copy`;
    const customUrl = `vscode://kilocode.kilo-code/kilocode/open?actorEmail=${encodeURIComponent(
      canaryEmail
    )}&file=src%2Fapp.ts`;
    const rootRelativeUrl = `/profile?STATE=${canarySecret}&foo=bar`;
    const nestedCallbackPath = `/users/sign_in?callbackPath=${encodeURIComponent(
      `/credits?token=${canarySecret}&tab=usage`
    )}&plan=pro`;
    const sensitivePathUrl = `/auth/verify-magic-link?email=${encodeURIComponent(
      canaryEmail
    )}&next=home`;
    const benignUrl = 'https://app.kilo.ai/cloud/sessions?tab=recent';
    const benignCustomUrl = 'vscode://kilocode.kilo-code/kilocode/open?file=src%2Fapp.ts';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Links: ${absoluteUrl} ${rootRelativeUrl} ${benignUrl}`,
        $elements_chain: `a:attr__href="${customUrl}" b:attr__href="${sensitivePathUrl}"`,
        $elements: [
          {
            tag_name: 'a',
            $el_text: `Go ${nestedCallbackPath}`,
            attr__href: benignCustomUrl,
            attributes: { attr__class: 'Plain label: no links here' },
          },
        ],
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('canary.pii.marker');
    expect(serialized).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe(
      `Links: https://app.kilo.ai/cloud/sessions?tab=recent&utm_source=copy /profile?foo=bar ${benignUrl}`
    );
    expect(event.properties.$elements_chain).toBe(
      'a:attr__href="vscode://kilocode.kilo-code/kilocode/open?file=src%2Fapp.ts" b:attr__href="/auth/verify-magic-link"'
    );
    expect(event.properties.$elements[0].$el_text).toBe(
      'Go /users/sign_in?callbackPath=%2Fcredits%3Ftab%3Dusage&plan=pro'
    );
    expect(event.properties.$elements[0].attr__href).toBe(benignCustomUrl);
    expect(event.properties.$elements[0].attributes.attr__class).toBe('Plain label: no links here');
  });

  it('sanitizes root-relative URLs after arbitrary delimiters and preserves trailing punctuation', () => {
    const canarySecret = 'canary-secret-marker-2d9a4e';
    const canaryEmail = 'canary.pii.marker@example.test';
    const delimited = [
      `\`/profile?token=${canarySecret}\``,
      `{/profile?state=${canarySecret}}`,
      `|/profile?token=${canarySecret}|`,
      `>/profile?state=${canarySecret}`,
      `;/profile?token=${canarySecret}`,
      String.raw`\/profile?state=${canarySecret}`,
    ].join(' ');
    const punctuated = `See (https://app.kilo.ai/help?email=${encodeURIComponent(canaryEmail)}).`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `${delimited} ${punctuated}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(JSON.stringify(event)).not.toContain('canary.pii.marker');
    expect(event.properties.$el_text).toBe(
      [
        `\`/profile\``,
        '{/profile}',
        '|/profile|',
        '>/profile',
        ';/profile',
        String.raw`\/profile`,
        'See (https://app.kilo.ai/help).',
      ].join(' ')
    );
  });

  it('preserves sanitized fragments and protocol-relative authorities in embedded URLs', () => {
    const canarySecret = 'canary-secret-marker-6e1c7b';
    const fragments = [
      `https://app.kilo.ai/profile?state=${canarySecret}&foo=bar#section`,
      `/profile?state=${canarySecret}&foo=bar#section`,
      `//app.kilo.ai/profile?state=${canarySecret}&foo=bar#section`,
      `vscode://kilocode.kilo-code/profile?state=${canarySecret}&foo=bar#section`,
      `https://app.kilo.ai/profile?state=${canarySecret}#note=hello%20world`,
      `https://app.kilo.ai/profile?state=${canarySecret}&foo=bar#token=${canarySecret}&section=help`,
    ];

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: fragments.join(' '),
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe(
      [
        'https://app.kilo.ai/profile?foo=bar#section',
        '/profile?foo=bar#section',
        '//app.kilo.ai/profile?foo=bar#section',
        'vscode://kilocode.kilo-code/profile?foo=bar#section',
        'https://app.kilo.ai/profile#note=hello%20world',
        'https://app.kilo.ai/profile?foo=bar#section=help',
      ].join(' ')
    );
  });

  it('leaves benign normalized fragments and punctuation untouched', () => {
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text:
          'See (https://app.kilo.ai/help?topic=billing#note=hello%20world), then https://app.kilo.ai/help?topic=billing.',
      },
    });

    expect(event.properties.$el_text).toBe(
      'See (https://app.kilo.ai/help?topic=billing#note=hello%20world), then https://app.kilo.ai/help?topic=billing.'
    );
  });

  it('returns unchanged events without mutating them', () => {
    const event = {
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: 'Contact support at https://app.kilo.ai/help?topic=billing',
        $elements_chain: 'a:attr__href="https://app.kilo.ai/help?topic=billing"',
        $elements: [{ tag_name: 'a', $el_text: 'Help' }],
      },
    };

    expect(sanitizePostHogEvent(event)).toBe(event);
  });

  it('passes through missing events', () => {
    expect(sanitizePostHogEvent(null)).toBeNull();
  });
});
