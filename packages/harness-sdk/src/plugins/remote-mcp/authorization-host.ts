const parseOctet = (part: string): number => (/^\d{1,3}$/u.test(part) ? Number(part) : Number.NaN);

const isOctet = (octet: number): boolean => Number.isInteger(octet) && octet >= 0 && octet <= 255;

const parseIpv4 = (hostname: string): readonly number[] | undefined => {
  const parts = hostname.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  const octets = parts.map(parseOctet);
  return octets.every(isOctet) ? octets : undefined;
};

const isNonPublicIpv4 = ([first = 0, second = 0, third = 0]: readonly number[]): boolean =>
  first === 0 ||
  first === 10 ||
  first === 127 ||
  (first === 100 && second >= 64 && second <= 127) ||
  (first === 169 && second === 254) ||
  (first === 172 && second >= 16 && second <= 31) ||
  (first === 192 && second === 0 && third === 0) ||
  (first === 192 && second === 0 && third === 2) ||
  (first === 192 && second === 88 && third === 99) ||
  (first === 192 && second === 168) ||
  (first === 198 && (second === 18 || second === 19)) ||
  (first === 198 && second === 51 && third === 100) ||
  (first === 203 && second === 0 && third === 113) ||
  first >= 224;

const ipv4Tail = /(?<address>\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u;

const embeddedIpv6Groups = (ipv4: readonly number[]): string => {
  const [first = 0, second = 0, third = 0, fourth = 0] = ipv4;
  return `${((first << 8) | second).toString(16)}:${((third << 8) | fourth).toString(16)}`;
};

const expandEmbeddedIpv4 = (hostname: string): string | undefined => {
  const address = ipv4Tail.exec(hostname)?.groups?.['address'];
  if (address === undefined) {
    return hostname;
  }
  const ipv4 = parseIpv4(address);
  return ipv4 === undefined
    ? undefined
    : `${hostname.slice(0, -address.length)}${embeddedIpv6Groups(ipv4)}`;
};

const parseIpv6Groups = (part: string): readonly number[] | undefined => {
  if (part === '') {
    return [];
  }
  const groups = part.split(':');
  return groups.every(group => /^[0-9a-f]{1,4}$/iu.test(group))
    ? groups.map(group => Number.parseInt(group, 16))
    : undefined;
};

const joinIpv6Halves = (halves: readonly string[]): readonly number[] | undefined => {
  const [leftPart = '', rightPart] = halves;
  const left = parseIpv6Groups(leftPart);
  const right = rightPart === undefined ? [] : parseIpv6Groups(rightPart);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if (rightPart === undefined) {
    return left.length === 8 ? left : undefined;
  }
  const missing = 8 - left.length - right.length;
  return missing < 0 ? undefined : [...left, ...Array.from({ length: missing }, () => 0), ...right];
};

const expandIpv6 = (hostname: string): readonly number[] | undefined => {
  const withoutZone = hostname.split('%')[0] ?? '';
  const expanded = expandEmbeddedIpv4(withoutZone);
  if (expanded === undefined) {
    return undefined;
  }
  const halves = expanded.split('::');
  return halves.length > 2 ? undefined : joinIpv6Halves(halves);
};

const hex = (digits: string): number => Number.parseInt(digits, 16);

const isGlobalUnicastIpv6 = ([first = 0]: readonly number[]): boolean =>
  (first & hex('E000')) === hex('2000');

const isReservedIpv6 = ([first = 0, second = 0, third = 0]: readonly number[]): boolean =>
  (first === hex('0100') && second === 0 && third === 0) ||
  (first === hex('2001') && (second & hex('FE00')) === 0) ||
  (first === hex('2001') && second === hex('0DB8')) ||
  (first & hex('FFF0')) === hex('3FF0') ||
  first === hex('3FFE');

const isNonPublicIpv6Scope = ([first = 0]: readonly number[]): boolean =>
  (first & hex('FE00')) === hex('FC00') ||
  (first & hex('FFC0')) === hex('FE80') ||
  (first & hex('FFC0')) === hex('FEC0') ||
  (first & hex('FF00')) === hex('FF00');

const isNonPublicTranslationIpv6 = ([first = 0, second = 0]: readonly number[]): boolean =>
  (first === hex('0064') && second === hex('FF9B')) || first === hex('2002');

const isNonPublicIpv6 = (hostname: string): boolean => {
  const groups = expandIpv6(hostname);
  return (
    groups === undefined ||
    !isGlobalUnicastIpv6(groups) ||
    isReservedIpv6(groups) ||
    isNonPublicIpv6Scope(groups) ||
    isNonPublicTranslationIpv6(groups)
  );
};

const NON_PUBLIC_SUFFIXES = [
  'arpa',
  'corp',
  'example',
  'home',
  'internal',
  'intranet',
  'invalid',
  'lan',
  'local',
  'localdomain',
  'localhost',
  'onion',
  'test',
] as const;

const withoutBrackets = (hostname: string): string =>
  hostname.endsWith(']') && hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;

const normalizeHostname = (raw: string): string =>
  withoutBrackets(raw.toLowerCase()).replace(/\.+$/u, '');

const hasNonPublicSuffix = (hostname: string): boolean =>
  NON_PUBLIC_SUFFIXES.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`));

const nonPublicAddress = (hostname: string): boolean | undefined => {
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== undefined) {
    return isNonPublicIpv4(ipv4);
  }
  if (/^[0-9.]+$/u.test(hostname)) {
    return true;
  }
  return hostname.includes(':') ? isNonPublicIpv6(hostname) : undefined;
};

const isNonPublicHostname = (rawHostname: string): boolean => {
  const hostname = normalizeHostname(rawHostname);
  if (hostname === '' || hasNonPublicSuffix(hostname)) {
    return true;
  }
  const address = nonPublicAddress(hostname);
  return address ?? !hostname.includes('.');
};

const isLoopbackIpv4 = ([
  first = 0,
  second = 0,
  third = 0,
  fourth = 0,
]: readonly number[]): boolean => first === 127 && second === 0 && third === 0 && fourth === 1;

const isLoopbackIpv6 = (hostname: string): boolean => {
  const groups = expandIpv6(hostname);
  return groups !== undefined && groups.slice(0, 7).every(group => group === 0) && groups[7] === 1;
};

const isLoopbackHostname = (rawHostname: string): boolean => {
  const hostname = normalizeHostname(rawHostname);
  if (hostname === 'localhost') {
    return true;
  }
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== undefined) {
    return isLoopbackIpv4(ipv4);
  }
  return hostname.includes(':') && isLoopbackIpv6(hostname);
};

export { isLoopbackHostname, isNonPublicHostname, parseIpv4 };
