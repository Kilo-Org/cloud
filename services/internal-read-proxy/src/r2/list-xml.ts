const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXml(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&([^&;]*);|&/g, (_match, entity: string | undefined) => {
    if (entity !== undefined) {
      const named = Object.hasOwn(XML_ENTITIES, entity) ? XML_ENTITIES[entity] : undefined;
      if (named !== undefined) return named;
      const codePoint = /^#x[\da-f]+$/i.test(entity)
        ? Number.parseInt(entity.slice(2), 16)
        : /^#\d+$/.test(entity)
          ? Number(entity.slice(1))
          : NaN;
      if (
        codePoint === 9 ||
        codePoint === 10 ||
        codePoint === 13 ||
        (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
        (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
        (codePoint >= 0x10000 && codePoint <= 0x10ffff)
      ) {
        return String.fromCodePoint(codePoint);
      }
    }
    throw new Error('Invalid S3 XML entity');
  });
}

const ROOT =
  /^\s*(?:<\?xml[^?]*\?>\s*)?<ListBucketResult(?:\s+xmlns=(?:"[^"]*"|'[^']*'))?\s*>([\s\S]*)<\/ListBucketResult>\s*$/;
const KEY = /<Key>([^<]*)<\/Key>/;
const SIZE = /<Size>(\d+)<\/Size>/;
const ETAG = /<ETag>([^<]+)<\/ETag>/;
const UPLOADED = /<LastModified>([^<]+)<\/LastModified>/;
const PREFIX = /<Prefix>([^<]*)<\/Prefix>/;

function textOf(xml: string, field: RegExp): string | undefined {
  const match = field.exec(xml)?.[1];
  return match === undefined ? undefined : decodeXml(match);
}

export function parseR2ListXml(xml: string, limit: number) {
  const contents = ROOT.exec(xml)?.[1]?.trim();
  if (!contents) throw new Error('Invalid S3 list response');
  const child = /\s*<([A-Za-z][A-Za-z0-9]*)(?:>([\s\S]*?)<\/\1>|\s*\/>)/y;
  let truncated: boolean | undefined;
  let nextCursor: string | null = null;

  const objects = [];
  const prefixes = [];
  while (child.lastIndex < contents.length) {
    const match = child.exec(contents);
    if (!match) throw new Error('Invalid S3 list field');
    const [, tag, value = ''] = match;
    if (tag === 'Contents') {
      const key = textOf(value, KEY);
      const size = Number(textOf(value, SIZE));
      const etag = textOf(value, ETAG);
      const uploaded = Date.parse(textOf(value, UPLOADED) ?? '');
      if (
        key === undefined ||
        key.length === 0 ||
        !Number.isSafeInteger(size) ||
        etag === undefined ||
        !Number.isFinite(uploaded)
      ) {
        throw new Error('Invalid S3 object metadata');
      }
      objects.push({ key, size, etag, uploaded: new Date(uploaded).toISOString() });
    } else if (tag === 'CommonPrefixes') {
      const prefix = textOf(value, PREFIX);
      if (prefix === undefined) throw new Error('Invalid S3 common prefix');
      prefixes.push(prefix);
    } else if (tag === 'IsTruncated') {
      if (truncated !== undefined || (value !== 'true' && value !== 'false')) {
        throw new Error('Invalid S3 list truncation flag');
      }
      truncated = value === 'true';
    } else if (tag === 'NextContinuationToken') {
      if (nextCursor !== null || value.length === 0 || value.includes('<')) {
        throw new Error('Invalid S3 continuation token');
      }
      nextCursor = decodeXml(value);
    }
    if (objects.length + prefixes.length > limit) throw new Error('Invalid S3 list page size');
  }
  if (
    truncated === undefined ||
    truncated !== (nextCursor !== null) ||
    (nextCursor !== null && nextCursor.length > 1024)
  ) {
    throw new Error('Invalid S3 list pagination');
  }
  return { objects, prefixes, nextCursor, truncated };
}
