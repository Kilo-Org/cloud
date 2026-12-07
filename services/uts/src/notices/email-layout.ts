import { EMAIL_DARK_MODE_STYLES, escapeHtml } from '@kilocode/app-shared/email-theme';

/**
 * The HTML part of every UTS email, in the layout of Web's transactional emails
 * (`packages/web-shared/src/emails`, design table in its AGENTS.md): a heading, the body, a boxed
 * security note, a divided footer and Kilo's branding footer, inline light colors with the shared
 * `kc-*` dark palette, system fonts only, no image, script or external resource. A block takes
 * text, never HTML: every value is escaped here.
 */

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO_FONT = "'SF Mono', SFMono-Regular, Consolas, 'Liberation Mono', Menlo, monospace";

/** Web's 520px column; the width attribute holds it in Outlook, the style lets it shrink on a phone. */
const COLUMN =
  'width="520" cellpadding="0" cellspacing="0" role="presentation" style="width: 100%; max-width: 520px"';

export type EmailBlock =
  | { kind: 'paragraph'; text: string }
  /** Facts in the muted color, one per line. */
  | { kind: 'details'; lines: readonly string[] }
  /** Web's sign-in button, followed by the same URL to copy. */
  | { kind: 'link'; label: string; href: string }
  /** A one-time code in Web's code box, after a lead line. */
  | { kind: 'code'; lead: string; code: string };

export type EmailLayout = {
  title: string;
  body: readonly EmailBlock[];
  /** The boxed note: `lead` in bold, then `text`. */
  note: { lead: string; text: string };
  footer: readonly string[];
  /** The copyright year of the branding footer. */
  year: number;
};

/** A paragraph around `html`, which the caller has escaped. */
function paragraph(html: string, margin: string, size: string, colorClass: 'kc-text' | 'kc-muted') {
  const color = colorClass === 'kc-text' ? '#333' : '#555';
  return `<p class="${colorClass}" style="margin: ${margin}; ${size}; color: ${color}; font-family: ${FONT}">${html}</p>`;
}

function block(item: EmailBlock): string {
  switch (item.kind) {
    case 'paragraph':
      return paragraph(
        escapeHtml(item.text),
        '0 0 20px',
        'font-size: 16px; line-height: 24px',
        'kc-text'
      );
    case 'details':
      return paragraph(
        item.lines.map(escapeHtml).join('<br />'),
        '0 0 20px',
        'font-size: 14px; line-height: 1.5',
        'kc-muted'
      );
    case 'link': {
      const href = escapeHtml(item.href);
      return [
        `<table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr><td align="center" style="padding: 20px 0">`,
        `<a href="${href}" class="kc-btn" style="display: inline-block; padding: 10px 20px; background-color: #1a1a1a; color: #ffffff; text-decoration: none; border-radius: 7px; font-size: 13px; font-weight: 600; font-family: ${FONT}">${escapeHtml(item.label)}</a>`,
        '</td></tr></table>',
        paragraph(
          'Or copy and paste this link into your browser:',
          '20px 0 0',
          'font-size: 14px; line-height: 20px',
          'kc-text'
        ),
        `<p class="kc-muted" style="margin: 8px 0 20px; font-size: 13px; line-height: 20px; color: #555; word-break: break-all; font-family: ${FONT}">${href}</p>`,
      ].join('\n');
    }
    case 'code':
      return [
        paragraph(escapeHtml(item.lead), '0', 'font-size: 14px; line-height: 20px', 'kc-text'),
        `<table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr><td align="center" style="padding: 10px 0 20px">`,
        `<span class="kc-box kc-strong" style="display: inline-block; padding: 16px 28px; background-color: #f6f6f4; border: 1px solid #ebebea; border-radius: 10px; font-family: ${MONO_FONT}; font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #1a1a1a">${escapeHtml(item.code)}</span>`,
        '</td></tr></table>',
      ].join('\n');
  }
}

export function emailHtml(email: EmailLayout): string {
  const title = escapeHtml(email.title);
  const footer = email.footer
    .map((line, index) =>
      paragraph(
        escapeHtml(line),
        index === 0 ? '0' : '12px 0 0',
        'font-size: 13px; line-height: 18px',
        'kc-muted'
      )
    )
    .join('\n');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
${EMAIL_DARK_MODE_STYLES}</head>
<body class="kc-page kc-strong" style="margin: 0; padding: 0; font-family: ${FONT}; color: #1a1a1a">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" class="kc-page">
<tr><td align="center" style="padding: 40px 20px">
<table ${COLUMN}>
<tr><td style="padding: 40px 40px 20px">
<h1 class="kc-strong" style="margin: 0; font-size: 24px; font-weight: 700; color: #1a1a1a; font-family: ${FONT}">${title}</h1>
</td></tr>
<tr><td style="padding: 0 40px 30px">
${email.body.map(block).join('\n')}
</td></tr>
<tr><td style="padding: 0 40px 30px">
<div class="kc-box" style="background-color: #f6f6f4; border: 1px solid #ebebea; padding: 14px 16px; border-radius: 10px">
<p class="kc-muted" style="margin: 0; font-size: 14px; line-height: 1.5; color: #555; font-family: ${FONT}"><strong class="kc-strong" style="color: #1a1a1a">${escapeHtml(email.note.lead)}</strong> ${escapeHtml(email.note.text)}</p>
</div>
</td></tr>
<tr><td class="kc-divider" style="padding: 20px 40px 40px; border-top: 1px solid #ebebea">
${footer}
</td></tr>
</table>
<table ${COLUMN}>
<tr><td align="center" class="kc-divider" style="padding: 30px 20px; border-top: 1px solid #eee">
<p class="kc-faint" style="margin: 0; font-size: 11px; color: #ccc; font-family: ${FONT}">&copy; ${email.year} Kilo Code, Inc<br />455 Market St, Ste 1940 PMB 993504<br />San Francisco, CA 94105, USA</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
}
