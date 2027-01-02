export const sanitizeTabContextText = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const sanitizeTabContextUrl = (url: string, invalidFallback = '[invalid URL]'): string => {
  try {
    const parsedUrl = new URL(url);

    parsedUrl.username = '';
    parsedUrl.password = '';
    parsedUrl.search = '';
    parsedUrl.hash = '';

    return parsedUrl.toString();
  } catch {
    return invalidFallback;
  }
};
