import 'server-only';
import { randomBytes } from 'node:crypto';

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

export function guidedIssuerForm(issuer: URL, fields: Record<string, string | undefined>) {
  const inputs = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeAttribute(name)}" value="${escapeAttribute(value ?? '')}">`
    )
    .join('');
  const nonce = randomBytes(16).toString('base64');
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Continue to sign-in</title>
      <form id="reconnect" method="post" action="${escapeAttribute(issuer.href)}">
        ${inputs}
        <button type="submit">Continue to sign-in</button>
      </form><script nonce="${nonce}">document.getElementById('reconnect').requestSubmit()</script></html>`,
    {
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'text/html; charset=utf-8',
        'Referrer-Policy': 'origin',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${issuer.origin}; frame-ancestors 'none'; base-uri 'none'`,
      },
    }
  );
}
