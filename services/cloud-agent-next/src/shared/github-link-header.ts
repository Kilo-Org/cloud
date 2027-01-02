const GITHUB_API = 'https://api.github.com';

export function splitLinkEntries(header: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let inAngle = false;
  let inQuote = false;
  let escaped = false;
  for (let index = 0; index < header.length; index += 1) {
    const char = header[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuote) {
      if (char === '\\') escaped = true;
      else if (char === '"') inQuote = false;
      continue;
    }
    if (inAngle) {
      if (char === '>') inAngle = false;
      continue;
    }
    if (char === '<') {
      inAngle = true;
      continue;
    }
    if (char === '"') {
      inQuote = true;
      continue;
    }
    if (char === ',') {
      entries.push(header.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(header.slice(start));
  return entries;
}

export function parseLinkParams(input: string): Record<string, string> {
  const params: Record<string, string> = {};
  let index = 0;
  while (index < input.length) {
    while (index < input.length && (input[index] === ';' || /\s/.test(input[index]))) index += 1;
    if (index >= input.length) break;
    const keyStart = index;
    while (
      index < input.length &&
      input[index] !== '=' &&
      input[index] !== ';' &&
      !/\s/.test(input[index])
    ) {
      index += 1;
    }
    const key = input.slice(keyStart, index).toLowerCase();
    while (index < input.length && /\s/.test(input[index])) index += 1;
    if (input[index] !== '=') continue;
    index += 1;
    while (index < input.length && /\s/.test(input[index])) index += 1;
    let value = '';
    if (input[index] === '"') {
      index += 1;
      while (index < input.length) {
        const char = input[index];
        if (char === '\\' && index + 1 < input.length) {
          value += input[index + 1];
          index += 2;
          continue;
        }
        if (char === '"') {
          index += 1;
          break;
        }
        value += char;
        index += 1;
      }
    } else {
      const valueStart = index;
      while (index < input.length && input[index] !== ';' && !/\s/.test(input[index])) index += 1;
      value = input.slice(valueStart, index);
    }
    if (key.length > 0) params[key] = value;
  }
  return params;
}

export function parseLinkPage(rawUrl: string): number | null {
  let url: URL;
  try {
    url = new URL(rawUrl, GITHUB_API);
  } catch {
    return null;
  }
  const values = url.searchParams.getAll('page');
  if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0] ?? '')) return null;
  const page = Number(values[0]);
  return Number.isSafeInteger(page) ? page : null;
}
