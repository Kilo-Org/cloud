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

export const sanitizeTabContextTitle = (title: string): string => {
  const normalized = title.replaceAll(/[\p{Cc}\p{Cf}]/gu, '').trim();
  const sanitized = URL_PREFIX_PATTERN.test(normalized) ? sanitizeTabContextUrl(normalized) : title;

  return sanitizeTabContextText(sanitized);
};
