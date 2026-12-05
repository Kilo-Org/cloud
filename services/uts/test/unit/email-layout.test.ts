import { describe, expect, it } from 'vitest';
import { type EmailLayout, emailHtml } from '../../src/notices/email-layout';

/** The HTML part every UTS email shares: Web's layout, its dark classes, and escaping. */

const HOSTILE = `<b>&"'`;
const ESCAPED = '&lt;b&gt;&amp;&quot;&#039;';

const EVERY_BLOCK: EmailLayout = {
  title: HOSTILE,
  body: [
    { kind: 'paragraph', text: HOSTILE },
    { kind: 'details', lines: [HOSTILE, HOSTILE] },
    { kind: 'link', label: HOSTILE, href: `https://uts.example/l#t=${HOSTILE}` },
    { kind: 'code', lead: HOSTILE, code: HOSTILE },
  ],
  note: { lead: HOSTILE, text: HOSTILE },
  footer: [HOSTILE, HOSTILE],
  year: 2026,
};

/** The class that lets a dark client override each inline light color (Web's emails/AGENTS.md). */
const DARK_CLASS: readonly [RegExp, string][] = [
  [/(^|[^-])color: #1a1a1a/, 'kc-strong'],
  [/(^|[^-])color: #333(;|$)/, 'kc-text'],
  [/(^|[^-])color: #555(;|$)/, 'kc-muted'],
  [/(^|[^-])color: #ccc(;|$)/, 'kc-faint'],
  [/background-color: #f6f6f4/, 'kc-box'],
  [/border-top: 1px solid/, 'kc-divider'],
  [/background-color: #1a1a1a/, 'kc-btn'],
];

describe('email layout', () => {
  it('escapes every value of every block', () => {
    const html = emailHtml(EVERY_BLOCK);
    expect(html).not.toContain('<b>');
    // The title twice (<title> and the heading), the link twice (button and text), 10 others.
    expect(html.split(ESCAPED)).toHaveLength(14 + 1);
  });

  it('gives every inline palette color its dark class, and loads nothing external', () => {
    const html = emailHtml(EVERY_BLOCK);
    const tags = html.match(/<[a-z0-9]+\s[^>]*style="[^"]*"[^>]*>/g) ?? [];
    expect(tags.length).toBeGreaterThan(10);
    for (const tag of tags) {
      const style = /style="([^"]*)"/.exec(tag)?.[1] ?? '';
      const classes = (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ');
      for (const [pattern, darkClass] of DARK_CLASS) {
        if (pattern.test(style)) {
          expect({ tag, classes }).toEqual({ tag, classes: expect.arrayContaining([darkClass]) });
        }
      }
    }
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    expect(html).not.toMatch(/<script|<img|<link|src=|@import|url\(|background(-color)?: #fff/i);
  });
});
