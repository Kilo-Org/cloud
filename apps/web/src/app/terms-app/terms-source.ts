import { createLegalPageSource } from '@/app/legal-page-source';

export const TERMS_SOURCE_URL = 'https://kilo.ai/terms';

const TERMS_CONTACT_EMAIL = ['support', 'kilo.ai'].join('@');

export const TERMS_FALLBACK_HTML = `
<h1>Terms of Use</h1>
<p>The full Kilo terms are temporarily unavailable. Please try again shortly.</p>
<p>For terms questions, contact <a href="mailto:${TERMS_CONTACT_EMAIL}">${TERMS_CONTACT_EMAIL}</a>.</p>
`.trim();

const termsSource = createLegalPageSource({
  sourceUrl: TERMS_SOURCE_URL,
  missingMessage: 'Could not find terms content.',
  fallbackHtml: TERMS_FALLBACK_HTML,
});

export function extractTermsMainHtml(html: string): string {
  return termsSource.extractMainHtml(html);
}

/** The live terms, sanitized. Throws when the source cannot be read. */
export async function loadTermsMainHtml(): Promise<string> {
  return termsSource.loadMainHtml();
}

export async function fetchTermsMainHtml(): Promise<string> {
  return termsSource.fetchMainHtml();
}
