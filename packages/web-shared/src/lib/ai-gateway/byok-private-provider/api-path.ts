/**
 * `baseUrl` with the API path `path` (such as `/chat/completions` or `/models`) appended to its
 * path, before any query, such as Azure OpenAI's `?api-version=…`. Only the path changes, so the
 * URL keeps the base URL's origin.
 */
export function appendByokPrivateProviderApiPath(baseUrl: string, path: string): string {
  const query = baseUrl.indexOf('?');
  return query === -1
    ? `${baseUrl}${path}`
    : `${baseUrl.slice(0, query)}${path}${baseUrl.slice(query)}`;
}
