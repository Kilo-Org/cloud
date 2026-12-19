/**
 * Destination policy for outbound remote MCP requests.
 *
 * A remote MCP server can point OAuth discovery at arbitrary URLs. Every
 * request therefore has to stay on HTTPS, on a public host, and without
 * embedded credentials — unless it targets the exact origin of a loopback
 * server the caller configured. Nothing here uses a platform API.
 */

type IPv4Octets = readonly [number, number, number, number];
type IPv4Range = readonly [number, number, number, number, number];

const IPV4_ALL_BITS = 4_294_967_295;
const IPV6_GLOBAL_UNICAST_MASK = 57_344;
const IPV6_GLOBAL_UNICAST_PREFIX = 8_192;

const blockedIPv4Ranges: readonly IPv4Range[] = [
  // This host.
  [0, 0, 0, 0, 8],
  // Private.
  [10, 0, 0, 0, 8],
  // Carrier-grade NAT.
  [100, 64, 0, 0, 10],
  // Loopback.
  [127, 0, 0, 0, 8],
  // Link-local and cloud metadata.
  [169, 254, 0, 0, 16],
  // Private.
  [172, 16, 0, 0, 12],
  // IETF protocol assignments.
  [192, 0, 0, 0, 24],
  // Documentation.
  [192, 0, 2, 0, 24],
  // Deprecated 6to4 relay anycast.
  [192, 88, 99, 0, 24],
  // Private.
  [192, 168, 0, 0, 16],
  // Benchmarking.
  [198, 18, 0, 0, 15],
  // Documentation.
  [198, 51, 100, 0, 24],
  // Documentation.
  [203, 0, 113, 0, 24],
  // Multicast.
  [224, 0, 0, 0, 4],
  // Reserved and broadcast.
  [240, 0, 0, 0, 4],
];

const loopbackHostnames = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const blockedExactHostnames = new Set([
  'localhost',
  'local',
  'internal',
  'home.arpa',
  'localdomain',
]);

const blockedHostnameSuffixes = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.localdomain',
] as const;

const parseOctet = (part: string): number | undefined => {
  if (!/^[0-9]{1,3}$/u.test(part)) {
    return undefined;
  }
  const octet = Number(part);
  return octet <= 255 ? octet : undefined;
};

const parseIPv4Octets = (value: string): IPv4Octets | undefined => {
  const parts = value.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  const [first, second, third, fourth] = parts.map(parseOctet);
  if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
    return undefined;
  }
  return [first, second, third, fourth];
};

const ipv4Number = ([first, second, third, fourth]: IPv4Octets): number =>
  ((first << 24) | (second << 16) | (third << 8) | fourth) >>> 0;

const inIPv4Range = (value: number, range: IPv4Range): boolean => {
  const [first, second, third, fourth, prefix] = range;
  const mask = (IPV4_ALL_BITS << (32 - prefix)) >>> 0;
  const network = (ipv4Number([first, second, third, fourth]) & mask) >>> 0;
  return (value & mask) >>> 0 === network;
};

const isPublicIPv4 = (octets: IPv4Octets): boolean => {
  const value = ipv4Number(octets);
  return !blockedIPv4Ranges.some(range => inIPv4Range(value, range));
};

const stripBrackets = (hostname: string): string =>
  hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

const ipv4TailHex = (tail: string): string | undefined => {
  const octets = parseIPv4Octets(tail);
  if (octets === undefined) {
    return undefined;
  }
  const high = ((octets[0] << 8) | octets[1]).toString(16);
  const low = ((octets[2] << 8) | octets[3]).toString(16);
  return `${high}:${low}`;
};

const expandIPv4Tail = (text: string): string | undefined => {
  if (!text.includes('.')) {
    return text;
  }
  const colon = text.lastIndexOf(':');
  if (colon === -1) {
    return undefined;
  }
  const hex = ipv4TailHex(text.slice(colon + 1));
  if (hex === undefined) {
    return undefined;
  }
  return `${text.slice(0, colon + 1)}${hex}`;
};

const parseIPv6Part = (part: string): readonly number[] | undefined => {
  if (part.length === 0) {
    return [];
  }
  const tokens = part.split(':');
  if (!tokens.every(token => /^[0-9a-f]{1,4}$/iu.test(token))) {
    return undefined;
  }
  return tokens.map(token => Number.parseInt(token, 16));
};

const fillIPv6Groups = (
  head: readonly number[],
  tail: readonly number[]
): readonly number[] | undefined => {
  const missing = 8 - head.length - tail.length;
  if (missing < 1) {
    return undefined;
  }
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
};

const expandIPv6Halves = (halves: readonly string[]): readonly number[] | undefined => {
  const head = parseIPv6Part(halves[0] ?? '');
  if (head === undefined) {
    return undefined;
  }
  if (halves.length === 1) {
    return head.length === 8 ? head : undefined;
  }
  const tail = parseIPv6Part(halves[1] ?? '');
  if (tail === undefined) {
    return undefined;
  }
  return fillIPv6Groups(head, tail);
};

const parseIPv6Groups = (hostname: string): readonly number[] | undefined => {
  const stripped = stripBrackets(hostname);
  if (!stripped.includes(':')) {
    return undefined;
  }
  const text = expandIPv4Tail(stripped);
  if (text === undefined) {
    return undefined;
  }
  const halves = text.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  return expandIPv6Halves(halves);
};

const isGlobalUnicastIPv6 = (first: number): boolean =>
  (first & IPV6_GLOBAL_UNICAST_MASK) === IPV6_GLOBAL_UNICAST_PREFIX;

const isBlockedIPv6 = (first: number, second: number, third: number): boolean => {
  if (first === 8_194) {
    return true;
  }
  if (first === 8_193) {
    const orchid = (second & 65_520) === 16 || (second & 65_520) === 32;
    return second === 0 || (second === 2 && third === 0) || second === 3_512 || orchid;
  }
  return first === 16_383 && (second & 61_440) === 0;
};

const isPublicIPv6 = (groups: readonly number[]): boolean => {
  const [first, second, third] = groups;
  if (first === undefined || second === undefined || third === undefined) {
    return false;
  }
  if (!isGlobalUnicastIPv6(first)) {
    return false;
  }
  return !isBlockedIPv6(first, second, third);
};

const isPublicHostname = (hostname: string): boolean => {
  if (blockedExactHostnames.has(hostname)) {
    return false;
  }
  if (blockedHostnameSuffixes.some(suffix => hostname.endsWith(suffix))) {
    return false;
  }
  return hostname.includes('.');
};

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

/**
 * The exact origin of a caller-configured loopback server, or `undefined` when
 * the configured server is not loopback. Only this exact scheme, host and port
 * is exempt from the public HTTPS policy.
 */
const loopbackOriginOf = (serverUrl: string | undefined): string | undefined => {
  if (serverUrl === undefined) {
    return undefined;
  }
  const parsed = parseUrl(serverUrl);
  if (parsed === undefined) {
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  return loopbackHostnames.has(parsed.hostname.toLowerCase()) ? parsed.origin : undefined;
};

const nonPublicError = (hostname: string): Error =>
  new Error(`remote MCP request host is not public (${hostname})`);

const assertPublicIPv6 = (hostname: string): void => {
  const groups = parseIPv6Groups(hostname);
  if (groups === undefined || !isPublicIPv6(groups)) {
    throw nonPublicError(hostname);
  }
};

const assertPublicHost = (hostname: string): void => {
  const ipv4 = parseIPv4Octets(hostname);
  if (ipv4 !== undefined) {
    if (!isPublicIPv4(ipv4)) {
      throw nonPublicError(hostname);
    }
    return;
  }
  if (hostname.includes(':')) {
    assertPublicIPv6(hostname);
    return;
  }
  if (!isPublicHostname(hostname)) {
    throw nonPublicError(hostname);
  }
};

const assertAllowedDestination = (parsed: URL, loopbackOrigin: string | undefined): void => {
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('remote MCP request URL must not include username or password credentials');
  }
  if (loopbackOrigin !== undefined && parsed.origin === loopbackOrigin) {
    return;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`remote MCP request must use https (${parsed.protocol})`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/u, '');
  if (hostname.length === 0) {
    throw new Error('remote MCP request URL has no host');
  }
  assertPublicHost(hostname);
};

export { assertAllowedDestination, loopbackOriginOf };
