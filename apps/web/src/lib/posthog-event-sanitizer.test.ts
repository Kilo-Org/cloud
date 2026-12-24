import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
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

  it('redacts plain email addresses from autocapture text, attributes, and mailto hrefs', () => {
    const textEmail = 'canary.text.marker@example.test';
    const hrefEmail = 'canary.href.marker@example.test';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Contact ${textEmail} for help`,
        $elements_chain: `a:attr__href="mailto:${hrefEmail}"`,
        $elements: [
          {
            tag_name: 'a',
            $el_text: `Email ${textEmail}`,
            href: `mailto:${hrefEmail}`,
            'attr__aria-label': `Send to ${textEmail}`,
            attr__title: `Owner: ${textEmail}`,
            attributes: {
              'attr__aria-label': `Reply ${hrefEmail}`,
              attr__href: `mailto:${hrefEmail}`,
            },
          },
        ],
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('canary.text.marker');
    expect(serialized).not.toContain('canary.href.marker');
    expect(event.properties.$el_text).toBe('Contact [redacted-email] for help');
    expect(event.properties.$elements_chain).toBe('a:attr__href="mailto:[redacted-email]"');
    expect(event.properties.$elements).toEqual([
      {
        tag_name: 'a',
        $el_text: 'Email [redacted-email]',
        href: 'mailto:[redacted-email]',
        'attr__aria-label': 'Send to [redacted-email]',
        attr__title: 'Owner: [redacted-email]',
        attributes: {
          'attr__aria-label': 'Reply [redacted-email]',
          attr__href: 'mailto:[redacted-email]',
        },
      },
    ]);
  });

  it('redacts percent-encoded and domain-encoded email addresses', () => {
    const doubleEncodedEmail = encodeURIComponent(
      encodeURIComponent('canary.double.marker@example.test')
    );
    const deepEncodedEmail = 'canary.deep.marker%25252540example%252Etest';
    const encodedDomainEmail = 'canary.domain.marker@example%2Etest';
    const nestedCallback = `/users/sign_in?callbackPath=${encodeURIComponent(
      `/redirect?to=${encodeURIComponent('canary.callback.marker@example.test')}`
    )}`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Contact ${doubleEncodedEmail} ${encodedDomainEmail} ${nestedCallback}`,
        'attr__aria-label': `Email: ${deepEncodedEmail}`,
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('canary.double.marker');
    expect(serialized).not.toContain('canary.deep.marker');
    expect(serialized).not.toContain('canary.domain.marker');
    expect(serialized).not.toContain('canary.callback.marker');
    expect(event.properties.$el_text).toBe(
      'Contact [redacted-email] [redacted-email] /users/sign_in?callbackPath=%2Fredirect%3Fto%3D[redacted-email]'
    );
    expect(event.properties['attr__aria-label']).toBe('Email: [redacted-email]');
  });

  it('redacts encoded non-ASCII and special-character local parts', () => {
    const encodedNonAsciiEmail = 'jos%C3%A9@example.test';
    const encodedBangEmail = 'canary.bang%21local@example.test';
    const doubleEncodedBangEmail = 'canary.double%2521local@example.test';
    const encodedPunctuationEmail = 'canary.punct%2C%27%7C%5E%60local@example.test';
    const nestedEncodedNonAsciiEmail = `/redirect?to=${encodeURIComponent('jos%C3%A9@example.test')}`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Contact ${encodedNonAsciiEmail} ${encodedBangEmail} ${doubleEncodedBangEmail} ${encodedPunctuationEmail} ${nestedEncodedNonAsciiEmail}`,
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('jos%C3%A9');
    expect(serialized).not.toContain('canary.bang%21');
    expect(serialized).not.toContain('canary.double%2521');
    expect(serialized).not.toContain('canary.punct');
    expect(event.properties.$el_text).toBe(
      'Contact [redacted-email] [redacted-email] [redacted-email] [redacted-email] /redirect?to=[redacted-email]'
    );
  });

  it('redacts percent-encoded URL delimiter characters in email local parts', () => {
    const encodedQuestionLocal = 'user%3F@example.test';
    const encodedMidQuestionEmail = 'first%3Flast%40example.test';
    const encodedSlashEmail = 'first%2Flast%40example.test';
    const encodedEqualsEmail = 'first%3Dlast%40example.test';
    const doubleEncodedQuestionEmail = 'first%253Flast%2540example.test';
    const queryParamEmail = 'email=query.local%3Fmarker%40example.test';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Contact ${encodedQuestionLocal} ${encodedMidQuestionEmail} ${encodedSlashEmail} ${encodedEqualsEmail} ${doubleEncodedQuestionEmail} ${queryParamEmail}`,
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('user%3F');
    expect(serialized).not.toContain('first%3F');
    expect(serialized).not.toContain('first%2F');
    expect(serialized).not.toContain('first%3D');
    expect(serialized).not.toContain('first%253F');
    expect(serialized).not.toContain('query.local');
    expect(event.properties.$el_text).toBe(
      'Contact [redacted-email] [redacted-email] [redacted-email] [redacted-email] [redacted-email] email=[redacted-email]'
    );
  });

  it('redacts percent-encoded URL delimiter characters in email local parts inside URLs and paths', () => {
    const urlQueryQuestion = 'https://example.com/invite?invite=user%3F%40example.test';
    const urlQueryMidQuestion = 'https://example.com/invite?invite=first%3Flast%40example.test';
    const rootPathQuestion = '/users/user%3F%40example.test';
    const pathMidQuestion = '/users/first%3Flast%40example.test';
    const pathSlash = '/users/first%2Flast%40example.test';
    const urlPathSlash = 'https://example.com/users/first%2Flast%40example.test';
    const urlPathEquals = 'https://example.com/users/first%3Dlast%40example.test';
    const urlQueryEquals = 'https://example.com/invite?invite=first%3Dlast%40example.test';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: [
          urlQueryQuestion,
          urlQueryMidQuestion,
          rootPathQuestion,
          pathMidQuestion,
          pathSlash,
          urlPathSlash,
          urlPathEquals,
          urlQueryEquals,
        ].join(' '),
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('user%3F');
    expect(serialized).not.toContain('first%3F');
    expect(serialized).not.toContain('first%2F');
    expect(serialized).not.toContain('first%3D');
    expect(event.properties.$el_text).toBe(
      [
        'https://example.com/invite?invite=[redacted-email]',
        'https://example.com/invite?invite=[redacted-email]',
        '/users/[redacted-email]',
        '/users/[redacted-email]',
        '/users/[redacted-email]',
        'https://example.com/users/[redacted-email]',
        'https://example.com/users/[redacted-email]',
        'https://example.com/invite?invite=[redacted-email]',
      ].join(' ')
    );
  });

  it('preserves encoded URL delimiters when redacting encoded email addresses', () => {
    const encodedPath = '%2Fusers%2Fcanary.path.marker%40example.test';
    const multiLayerPath = '%252Fusers%252Fcanary.multi.marker%2540example.test';
    const whitespacePrefix = `Contact%2520canary.space.marker%2540example.test`;
    const queryDelimiters =
      'https://example.test/profile%253Fview%253Dcanary.query.marker%2540example.test';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `callbackPath=${encodedPath} ${multiLayerPath} ${whitespacePrefix} ${queryDelimiters}`,
        'attr__data-href': `https://example.test/profile?callbackPath=${encodedPath}`,
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('canary.path.marker');
    expect(serialized).not.toContain('canary.multi.marker');
    expect(serialized).not.toContain('canary.space.marker');
    expect(serialized).not.toContain('canary.query.marker');
    expect(event.properties.$el_text).toBe(
      'callbackPath=%2Fusers%2F[redacted-email] %252Fusers%252F[redacted-email] Contact%2520[redacted-email] https://example.test/profile%253Fview%253D[redacted-email]'
    );
    expect(event.properties['attr__data-href']).toBe(
      'https://example.test/profile?callbackPath=%2Fusers%2F[redacted-email]'
    );
  });

  it('redacts emails from long tokens without stalling', () => {
    const email = 'canary.long.marker@example.test';
    const longToken = `${'a'.repeat(20_000)}@${'b'.repeat(20_000)} ${'c'.repeat(20_000)}`;
    const input = `${longToken} ${email} ${'d'.repeat(20_000)}`;
    const script = `import { sanitizePostHogEvent } from './src/lib/posthog-event-sanitizer.ts';
const event = sanitizePostHogEvent({
  uuid: 'test-event',
  event: '$autocapture',
  properties: { $el_text: ${JSON.stringify(input)} },
});
process.stdout.write(JSON.stringify(event));`;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: join(__dirname, '../..'),
      encoding: 'utf8',
      timeout: 5_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const sanitized = JSON.parse(result.stdout) as { properties: { $el_text: string } };
    expect(sanitized.properties.$el_text).not.toContain('canary.long.marker');
    expect(sanitized.properties.$el_text).toBe(
      `${longToken} [redacted-email] ${'d'.repeat(20_000)}`
    );
  }, 10_000);

  it('sanitizes repeated multi-layer encoded percent runs without stalling', () => {
    const repeatedPercent = '%2525'.repeat(35);
    const repeatedLocalChars = `${'%252E'.repeat(35)}${'%252B'.repeat(35)}${'%252D'.repeat(35)}${'%255F'.repeat(35)}`;
    const encodedDotEmail = `${'%252E'.repeat(35)}%2540example.test`;
    const input = `${repeatedPercent}@ ${repeatedPercent}40example.test ${repeatedLocalChars}@ ${encodedDotEmail}`;
    const script = `import { sanitizePostHogEvent } from './src/lib/posthog-event-sanitizer.ts';
const event = sanitizePostHogEvent({
  uuid: 'test-event',
  event: '$autocapture',
  properties: { $el_text: ${JSON.stringify(input)} },
});
process.stdout.write(JSON.stringify(event));`;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: join(__dirname, '../..'),
      encoding: 'utf8',
      timeout: 5_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const sanitized = JSON.parse(result.stdout) as { properties: { $el_text: string } };
    expect(sanitized.properties.$el_text).toBe(
      `${repeatedPercent}@ [redacted-email] ${repeatedLocalChars}@ [redacted-email]`
    );
  }, 10_000);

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

  it('sanitizes unenumerated attr__* attributes, bare element URLs, and relative URLs', () => {
    const canarySecret = 'canary-secret-marker-4a8d2c';
    const canaryEmail = 'canary.pii.marker@example.test';
    const nestedCallbackPath = `/credits?token=${canarySecret}&tab=usage`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        'attr__data-url': `https://app.kilo.ai/profile?token=${canarySecret}&tab=settings`,
        'attr__aria-label': `Open https://app.kilo.ai/credits?email=${canaryEmail}&foo=bar`,
        $elements: [
          {
            tag_name: 'a',
            href: `https://app.kilo.ai/auth/verify-magic-link?email=${canaryEmail}&next=home`,
            src: `?token=${canarySecret}&size=large`,
            action: `#confirm_code=${canarySecret}&request_id=req_1`,
            'attr__data-href': `https://app.kilo.ai/profile?callbackPath=${encodeURIComponent(
              nestedCallbackPath
            )}&plan=pro`,
            attr__title: `See https://app.kilo.ai/help?state=${canarySecret}&topic=billing`,
            attributes: {
              'attr__data-url': `https://app.kilo.ai/profile?token=${canarySecret}&tab=settings`,
              'attr__aria-label': `Go https://app.kilo.ai/help?email=${canaryEmail}`,
              attr__srcset: `/image.png?token=${canarySecret} 1x`,
              attr__class: 'btn',
            },
            $el_text: `Open ?token=${canarySecret}&tab=usage and #confirm_code=${canarySecret}&request_id=req_2`,
            $elements_chain: `a:attr__href="https://app.kilo.ai/profile?token=${canarySecret}&foo=bar"`,
          },
        ],
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(canarySecret);
    expect(serialized).not.toContain('canary.pii.marker');
    expect(event.properties['attr__data-url']).toBe('https://app.kilo.ai/profile?tab=settings');
    expect(event.properties['attr__aria-label']).toBe('Open https://app.kilo.ai/credits?foo=bar');

    const element = event.properties.$elements[0];
    expect(element.href).toBe('https://app.kilo.ai/auth/verify-magic-link');
    expect(element.src).toBe('?size=large');
    expect(element.action).toBe('#request_id=req_1');
    expect(element['attr__data-href']).toBe(
      `https://app.kilo.ai/profile?callbackPath=${encodeURIComponent(
        '/credits?tab=usage'
      )}&plan=pro`
    );
    expect(element.attr__title).toBe('See https://app.kilo.ai/help?topic=billing');
    expect(element.attributes['attr__data-url']).toBe('https://app.kilo.ai/profile?tab=settings');
    expect(element.attributes['attr__aria-label']).toBe('Go https://app.kilo.ai/help');
    expect(element.attributes.attr__srcset).toBe('/image.png 1x');
    expect(element.attributes.attr__class).toBe('btn');
    expect(element.$el_text).toBe('Open ?tab=usage and #request_id=req_2');
    expect(element.$elements_chain).toBe('a:attr__href="https://app.kilo.ai/profile?foo=bar"');
  });

  it('sanitizes embedded URLs with unmatched parentheses', () => {
    const canarySecret = 'canary-secret-marker-3f6b1d';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open https://app.kilo.ai/profile(old?token=${canarySecret} and /profile)old?state=${canarySecret}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe('Open https://app.kilo.ai/profile(old and /profile)old');
  });

  it('sanitizes embedded relative URLs with delimiters', () => {
    const canarySecret = 'canary-secret-marker-5a2e8f';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open ?filter={team}&token=${canarySecret}&tab=usage and #section|a&confirm_code=${canarySecret}&request_id=req_1 and ?tab=usage,?token=${canarySecret}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe(
      'Open ?filter=%7Bteam%7D&tab=usage and #section%7Ca=&request_id=req_1 and ?tab=usage,'
    );
  });

  it('sanitizes embedded URLs when delimiters appear inside their query or fragment', () => {
    const canaryValue = 'canary-value-4c7e9a';
    const canaryNested = 'canary.nested.marker@example.test';
    const values = [
      `https://app.kilo.ai/profile?a=1,2&token=${canaryValue}#section`,
      `?filter={team}|a&token=${canaryValue}#section`,
      `https://app.kilo.ai/profile?a=1,2&token=${canaryValue}&redirect=https://other.com`,
      `https://app.kilo.ai/profile?a=1,2&token=${canaryValue}&redirect=https://other.com?email=${encodeURIComponent(
        canaryNested
      )}`,
    ];

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: values.join(' '),
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(canaryValue);
    expect(serialized).not.toContain('canary.nested.marker');
    expect(event.properties.$el_text).toBe(
      [
        'https://app.kilo.ai/profile?a=1%2C2#section',
        '?filter=%7Bteam%7D%7Ca#section',
        'https://app.kilo.ai/profile?a=1%2C2&redirect=https%3A%2F%2Fother.com',
        'https://app.kilo.ai/profile?a=1%2C2&redirect=https%3A%2F%2Fother.com%2F',
      ].join(' ')
    );
  });

  it('reduces nested query parameters in direct URL attributes', () => {
    const canaryValue = 'canary-value-7d2f5b';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: `https://app.kilo.ai/profile?token=${canaryValue}&next=profile?state=${canaryValue}`,
        $elements: [
          {
            tag_name: 'a',
            href: `https://app.kilo.ai/profile?token=${canaryValue}&next=profile?state=${canaryValue}`,
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.attr__href).toBe('https://app.kilo.ai/profile?next=profile');
    expect(event.properties.$elements[0].href).toBe('https://app.kilo.ai/profile?next=profile');
  });

  it('sanitizes direct URL attributes containing whitespace', () => {
    const canarySecret = 'canary-secret-marker-6d4c2a';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: `https://app.kilo.ai/profile?q=hello world&token=${canarySecret}`,
        'attr__data-query': `?q=hello world&token=${canarySecret}`,
        $elements: [
          {
            tag_name: 'a',
            attributes: {
              attr__src: `https://app.kilo.ai/avatar?name=hello world&token=${canarySecret}`,
            },
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.attr__href).toBe('https://app.kilo.ai/profile?q=hello+world');
    expect(event.properties['attr__data-query']).toBe('?q=hello+world');
    expect(event.properties.$elements[0].attributes.attr__src).toBe(
      'https://app.kilo.ai/avatar?name=hello+world'
    );
  });

  it('sanitizes path-relative URL attributes', () => {
    const canarySecret = 'canary-secret-marker-8b3f7e';
    const canaryEmail = 'canary.pii.marker@example.test';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: `api/avatar?email=${encodeURIComponent(canaryEmail)}`,
        attr__style: `background:url(img.png?token=${canarySecret})`,
        $elements: [
          {
            tag_name: 'a',
            href: `profile?token=${canarySecret}`,
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(JSON.stringify(event)).not.toContain('canary.pii.marker');
    expect(event.properties.attr__href).toBe('api/avatar');
    expect(event.properties.attr__style).toBe('background:url(img.png)');
    expect(event.properties.$elements[0].href).toBe('profile');
  });

  it('sanitizes embedded URLs with unmatched parentheses at the end of text', () => {
    const canaryValue = 'canary-value-1e4d7b';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open https://app.kilo.ai/profile(old?state=${canaryValue}`,
        $elements_chain: `a:attr__href="/profile)old?state=${canaryValue}"`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.$el_text).toBe('Open https://app.kilo.ai/profile(old');
    expect(event.properties.$elements_chain).toBe('a:attr__href="/profile)old"');
  });

  it('sanitizes embedded relative URLs with brace, pipe, backslash, and caret characters', () => {
    const canaryValue = 'canary-value-7b2c5e';
    const query = String.raw`?filter={team}\x^&state=${canaryValue}&tab=usage`;
    const fragment = `#section|a&code=${canaryValue}&request_id=req_1`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open ${query} and ${fragment}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.$el_text).toBe(
      'Open ?filter=%7Bteam%7D%5Cx%5E&tab=usage and #section%7Ca=&request_id=req_1'
    );
  });

  it('sanitizes direct URL attributes when a trailing value contains spaces', () => {
    const canaryValue = 'canary-value-2f8a6c';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: `https://app.kilo.ai/callback?state=${canaryValue} suffix`,
        'attr__data-query': `?state=${canaryValue} suffix`,
        $elements: [
          {
            tag_name: 'a',
            href: `api/avatar?state=${canaryValue} suffix`,
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.attr__href).toBe('https://app.kilo.ai/callback');
    expect(event.properties['attr__data-query']).toBe('');
    expect(event.properties.$elements[0].href).toBe('api/avatar');
  });

  it('sanitizes neighboring relative URLs in styles and punctuation-delimited text', () => {
    const canaryValue = 'canary-value-9d3b4f';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__style: `background:url(img.png?v=1),url(other.png?state=${canaryValue});background:url(third.png?state=${canaryValue})`,
        $el_text: `See ?tab=usage,profile?state=${canaryValue} and ?tab=usage,url(other.png?state=${canaryValue})`,
        $elements: [
          {
            tag_name: 'a',
            attributes: {
              attr__style: `background:url(img.png?state=${canaryValue});color:red`,
            },
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.attr__style).toBe(
      'background:url(img.png?v=1),url(other.png);background:url(third.png)'
    );
    expect(event.properties.$el_text).toBe('See ?tab=usage,profile and ?tab=usage,url(other.png)');
    expect(event.properties.$elements[0].attributes.attr__style).toBe(
      'background:url(img.png);color:red'
    );
  });

  it('sanitizes direct URL attributes containing braces or pipes before sensitive params', () => {
    const canarySecret = 'canary-secret-marker-9c3e1f';
    const canaryEmail = 'canary.pii.marker@example.test';
    const braced = `https://app.kilo.ai/profile/{team}?token=${canarySecret}&tab=members`;
    const piped = `https://app.kilo.ai/profile|list?email=${canaryEmail}&tab=members`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        'attr__data-url': braced,
        $elements: [{ tag_name: 'a', attributes: { attr__href: piped } }],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(JSON.stringify(event)).not.toContain('canary.pii.marker');
    expect(event.properties['attr__data-url']).toContain('tab=members');
    expect(event.properties.$elements[0].attributes.attr__href).toContain('tab=members');
  });

  it('redacts sensitive query and fragment parameters in query-only URLs', () => {
    const canaryQuerySecret = 'canary-secret-query-5b8e2d';
    const canaryFragmentSecret = 'canary-secret-fragment-7d4f1a';
    const values = [
      `?tab=usage#confirm_code=${canaryFragmentSecret}&request_id=req_1`,
      `?token=${canaryQuerySecret}&tab=usage#section`,
      `?token=${canaryQuerySecret}&tab=usage#confirm_code=${canaryFragmentSecret}&request_id=req_1`,
      `#confirm_code=${canaryFragmentSecret}&request_id=req_1`,
    ];

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: values.join(' '),
        $elements_chain: `a:attr__href="${values[0]}"`,
        $elements: [
          {
            tag_name: 'a',
            attributes: { attr__href: values[2] },
          },
        ],
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(canaryQuerySecret);
    expect(serialized).not.toContain(canaryFragmentSecret);
    expect(serialized).not.toContain('confirm_code');
    expect(serialized).not.toContain('%23confirm_code');
    expect(event.properties.$el_text).toBe(
      [
        '?tab=usage#request_id=req_1',
        '?tab=usage#section',
        '?tab=usage#request_id=req_1',
        '#request_id=req_1',
      ].join(' ')
    );
    expect(event.properties.$elements_chain).toBe('a:attr__href="?tab=usage#request_id=req_1"');
    expect(event.properties.$elements[0].attributes.attr__href).toBe('?tab=usage#request_id=req_1');
  });

  it('sanitizes direct query-only and fragment-only attributes with delimiters', () => {
    const canarySecret = 'canary-secret-marker-2e7c9a';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        'attr__data-query': `?filter={team}&token=${canarySecret}&tab=usage`,
        'attr__data-fragment': `#section|a&confirm_code=${canarySecret}&request_id=req_1`,
        $elements: [
          {
            tag_name: 'a',
            src: `?filter={team}&token=${canarySecret}&tab=usage`,
            action: `#section|a&confirm_code=${canarySecret}&request_id=req_1`,
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties['attr__data-query']).toBe('?filter=%7Bteam%7D&tab=usage');
    expect(event.properties['attr__data-fragment']).toBe('#section%7Ca=&request_id=req_1');
    expect(event.properties.$elements[0].src).toBe('?filter=%7Bteam%7D&tab=usage');
    expect(event.properties.$elements[0].action).toBe('#section%7Ca=&request_id=req_1');
  });

  it('sanitizes colon-prefixed structured attributes without truncating embedded URLs', () => {
    const canarySecret = 'canary-secret-marker-8a1f6c';
    const canaryEmail = 'canary.pii.marker@example.test';
    const style = `background:url(https://app.kilo.ai/a.png?token=${canarySecret}&v=1);background-image:url(https://app.kilo.ai/b.png?email=${encodeURIComponent(
      canaryEmail
    )})`;
    const label = `links:https://app.kilo.ai/profile?token=${canarySecret}&tab=members`;

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__style: style,
        'attr__data-label': label,
        $elements: [{ tag_name: 'div', attributes: { attr__style: style } }],
      },
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(canarySecret);
    expect(serialized).not.toContain('canary.pii.marker');
    expect(serialized).not.toContain(encodeURIComponent(canaryEmail));
    expect(event.properties['attr__style']).toBe(
      'background:url(https://app.kilo.ai/a.png?v=1);background-image:url(https://app.kilo.ai/b.png)'
    );
    expect(event.properties['attr__data-label']).toBe(
      'links:https://app.kilo.ai/profile?tab=members'
    );
    expect(event.properties.$elements[0].attributes.attr__style).toBe(
      'background:url(https://app.kilo.ai/a.png?v=1);background-image:url(https://app.kilo.ai/b.png)'
    );
  });

  it('handles repeated path characters in relative URL candidates', () => {
    const canarySecret = 'canary-secret-marker-1f4a8c';
    const repeated = `${'='.repeat(5000)}?token=${canarySecret}`;
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: repeated,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe('='.repeat(5000));
  });

  it('scans delimiter-prefixed relative URL candidates without stalling', () => {
    const canarySecret = 'canary-secret-marker-1f4a8c';
    const input = `^profile?token=${canarySecret} Pattern ^https?://`;
    const script = `import { sanitizePostHogEvent } from './src/lib/posthog-event-sanitizer.ts';
const event = sanitizePostHogEvent({
  uuid: 'test-event',
  event: '$autocapture',
  properties: { $el_text: ${JSON.stringify(input)} },
});
process.stdout.write(JSON.stringify(event));`;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: join(__dirname, '../..'),
      encoding: 'utf8',
      timeout: 5_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const sanitized = JSON.parse(result.stdout) as { properties: { $el_text: string } };
    expect(sanitized.properties.$el_text).toBe('^profile Pattern ^https?://');
  }, 10_000);

  it('scans long delimiter runs without rescanning suffixes', () => {
    const delimiters = `https://a/${';'.repeat(5000)}`;
    const equals = '='.repeat(5000);
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `${delimiters} ${equals}`,
      },
    });

    expect(event.properties.$el_text).toBe(`${delimiters} ${equals}`);
  });

  it('removes params that follow closing brackets in query and fragment values', () => {
    const canarySecret = 'canary-secret-marker-9a2c4e';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: [
          `Open https://app.kilo.ai/profile?x=1)&token=${canarySecret}`,
          `?tab=usage}&confirm_code=${canarySecret}`,
          `?filter=items]&token=${canarySecret}`,
        ].join(' '),
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe(
      'Open https://app.kilo.ai/profile?x=1) ?tab=usage} ?filter=items]'
    );
  });

  it('removes params after spaces inside embedded query values', () => {
    const canarySecret = 'canary-secret-marker-5d8e2b';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `See https://app.kilo.ai/profile?q=hello world&token=${canarySecret}`,
        attr__style: `background:url('img.png?q=hello world&token=${canarySecret}')`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe('See https://app.kilo.ai/profile?q=hello+world');
    expect(event.properties.attr__style).toBe("background:url('img.png?q=hello+world')");
  });

  it('removes params after closer-followed text, bracket tokens, and control breaks', () => {
    const canarySecret = 'canary-secret-marker-4f8a2c';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: [
          `Open https://app.kilo.ai/profile?x=1)extra&token=${canarySecret}&tab=usage`,
          `See https://app.kilo.ai/profile?q=hello (world)&token=${canarySecret}`,
          `profile?to\nken=${canarySecret}`,
          `https://app.kilo.ai/profile?confirm_\ncode=${canarySecret}`,
        ].join(' '),
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe(
      [
        'Open https://app.kilo.ai/profile?x=1)extra&tab=usage',
        'See https://app.kilo.ai/profile?q=hello+%28world%29',
        'profile',
        'https://app.kilo.ai/profile',
      ].join(' ')
    );
  });

  it('removes params after repeated or control whitespace inside queries', () => {
    const canarySecret = 'canary-value-6a4c2e';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `See https://app.kilo.ai/profile?q=hello beautiful world&token=${canarySecret} and ?q=hello\tworld&token=${canarySecret}`,
        attr__href: ` https://app.kilo.ai/profile?q=hello\tworld&token=${canarySecret}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe(
      'See https://app.kilo.ai/profile?q=hello+beautiful+world and ?q=helloworld'
    );
    expect(event.properties.attr__href).toBe(' https://app.kilo.ai/profile?q=helloworld');
  });

  it('removes params after repeated closers and punctuation', () => {
    const canarySecret = 'canary-value-2b8d4f';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: [
          `Open https://app.kilo.ai/profile?x=1))&token=${canarySecret}`,
          `?tab=usage},&confirm_code=${canarySecret}`,
          `https://app.kilo.ai/profile?x=1)&tab=usage#confirm_code=${canarySecret}&request_id=req_1`,
        ].join(' '),
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.$el_text).toBe(
      [
        'Open https://app.kilo.ai/profile?x=1))',
        '?tab=usage},',
        'https://app.kilo.ai/profile?x=1)&tab=usage#request_id=req_1',
      ].join(' ')
    );
  });

  it('trims leading whitespace when classifying direct URL attributes', () => {
    const canarySecret = 'canary-secret-marker-3c7e1a';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: ` https://app.kilo.ai/profile?q=hello world&token=${canarySecret}`,
        $elements: [
          {
            tag_name: 'a',
            attributes: {
              attr__href: `\nhttps://app.kilo.ai/profile?q=hello world&token=${canarySecret}`,
            },
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.attr__href).toBe(' https://app.kilo.ai/profile?q=hello+world');
    expect(event.properties.$elements[0].attributes.attr__href).toBe(
      '\nhttps://app.kilo.ai/profile?q=hello+world'
    );
  });

  it('ignores ASCII tabs and line breaks inside relative URL keys', () => {
    const canarySecret = 'canary-secret-marker-7e2d5f';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: `profile?tab=usage&to\nken=${canarySecret}`,
        $elements: [
          {
            tag_name: 'a',
            attributes: {
              attr__href: `#section=help&confirm_\ncode=${canarySecret}`,
            },
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.attr__href).toBe('profile?tab=usage');
    expect(event.properties.$elements[0].attributes.attr__href).toBe('#section=help');
  });

  it('redacts normalized and encoded capability paths in relative attributes', () => {
    const inviteSecret = 'canary-invite-marker-4c8b1d';
    const shareSecret = 'canary-share-marker-2d6f9a';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: `users/accept-invite/${inviteSecret}`,
        $elements: [
          {
            tag_name: 'a',
            href: `s/./${shareSecret}`,
            attributes: {
              attr__href: '%73/share-secret?tab=1',
            },
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(inviteSecret);
    expect(JSON.stringify(event)).not.toContain('share-secret');
    expect(event.properties.attr__href).toBe('users/accept-invite/:token');
    expect(event.properties.$elements[0].href).toBe('s/:share_token');
    expect(event.properties.$elements[0].attributes.attr__href).toBe('s/:share_token?tab=1');
  });

  it('redacts encoded and normalized capability paths in absolute attributes', () => {
    const shareSecret = 'canary-share-marker-c3e5a7';

    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__href: `vscode://kilocode.kilo-code/kilocode/%73/${shareSecret}?tab=1`,
        $elements: [
          {
            tag_name: 'a',
            href: `https://app.kilo.ai/%73/${shareSecret}?token=${shareSecret}`,
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(shareSecret);
    expect(event.properties.attr__href).toBe(
      'vscode://kilocode.kilo-code/kilocode/s/:share_token?tab=1'
    );
    expect(event.properties.$elements[0].href).toBe('https://app.kilo.ai/s/:share_token');
  });

  it('sanitizes each srcset candidate independently', () => {
    const canarySecret = 'canary-secret-marker-8f2c6d';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__srcset: `/a.png?token=${canarySecret} 1x, /b.png 2x`,
        $elements: [
          {
            tag_name: 'img',
            attributes: {
              attr__srcset: `/c.png?token=${canarySecret} 1x, /d.png 2x`,
            },
          },
        ],
      },
    });

    expect(JSON.stringify(event)).not.toContain(canarySecret);
    expect(event.properties.attr__srcset).toBe('/a.png 1x, /b.png 2x');
    expect(event.properties.$elements[0].attributes.attr__srcset).toBe('/c.png 1x, /d.png 2x');
  });

  it('preserves benign attributes and avoids adding attributes to elements without one', () => {
    const benign = {
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        attr__class: 'btn',
        attr__id: 'submit',
        'attr__data-url': '/help?topic=billing',
        $elements: [
          {
            tag_name: 'a',
            attr__href: '/help?topic=billing',
            attr__title: 'Plain text',
            attributes: { attr__class: 'btn', attr__id: 'submit', attr__title: 'Plain text' },
          },
        ],
      },
    };
    expect(sanitizePostHogEvent(benign)).toBe(benign);

    const mixed = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $elements: [
          {
            tag_name: 'a',
            attr__href: 'https://app.kilo.ai/profile?token=secret&foo=bar',
          },
        ],
      },
    });
    expect(mixed.properties.$elements[0]).toEqual({
      tag_name: 'a',
      attr__href: 'https://app.kilo.ai/profile?foo=bar',
    });
    expect('attributes' in mixed.properties.$elements[0]).toBe(false);
  });

  it('removes continuation parameters after a trailing query marker and closer', () => {
    const canaryValue = 'canary-value-6d8f1c';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open https://app.kilo.ai/profile?)&token=${canaryValue}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.$el_text).toBe('Open https://app.kilo.ai/profile?)');
  });

  it('removes nested parameters after long delimiter-prefixed relative URLs', () => {
    const canaryValue = 'canary-value-2f7e4a';
    const prefix = '='.repeat(8);
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `${prefix}?next=profile?token=${canaryValue}`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.$el_text).toBe(`${prefix}?next=profile`);
  });

  it('removes continuation parameters after whitespace-separated tokens following closers', () => {
    const canaryValue = 'canary-value-3a7c5e';
    const event = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open https://app.kilo.ai/profile?x=1) &y=2 &token=${canaryValue}`,
        attr__style: `background:url('/profile?x=1) &y=2 &token=${canaryValue}')`,
      },
    });

    expect(JSON.stringify(event)).not.toContain(canaryValue);
    expect(event.properties.$el_text).toBe('Open https://app.kilo.ai/profile?x=1) &y=2 ');
    expect(event.properties.attr__style).toBe("background:url('/profile?x=1) &y=2 ')");
  });

  it('removes continuation parameters separated from closers by whitespace or controls', () => {
    const canaryValue = 'canary-value-9e3b5d';
    const spaced = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open https://app.kilo.ai/profile?x=1) &token=${canaryValue}`,
      },
    });
    const controlled = sanitizePostHogEvent({
      uuid: 'test-event',
      event: '$autocapture',
      properties: {
        $el_text: `Open https://app.kilo.ai/profile?x=1)&confirm_\ncode=${canaryValue}`,
      },
    });

    expect(JSON.stringify(spaced)).not.toContain(canaryValue);
    expect(JSON.stringify(controlled)).not.toContain(canaryValue);
    expect(spaced.properties.$el_text).toBe('Open https://app.kilo.ai/profile?x=1) ');
    expect(controlled.properties.$el_text).toBe('Open https://app.kilo.ai/profile?x=1)');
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
