export const sanitizeTabContextText = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const URL_PREFIX_PATTERN = /^[a-z][a-z\d+.-]*:\/\//i;

export const sanitizeTabContextUrl = (url: string): string => {
  try {
    const parsedUrl = new URL(url);

    parsedUrl.username = '';
    parsedUrl.password = '';
    parsedUrl.search = '';
    parsedUrl.hash = '';

    return parsedUrl.toString();
  } catch {
    return '[invalid URL]';
  }
};

const normalizeTabContextTitle = (title: string): string =>
  title.replaceAll(/[\p{Cc}\p{Cf}]/gu, '').trim();

/** Whether a title keeps any visible text once control and format characters are ignored. */
export const hasVisibleTabContextTitle = (title: string): boolean =>
  normalizeTabContextTitle(title) !== '';

/** Shortens a URL-valued title to its origin and path. */
export const stripTabContextUrlDetails = (title: string): string => {
  const normalized = normalizeTabContextTitle(title);

  return URL_PREFIX_PATTERN.test(normalized) ? sanitizeTabContextUrl(normalized) : title;
};

export const sanitizeTabContextTitle = (title: string): string =>
  sanitizeTabContextText(stripTabContextUrlDetails(title));
