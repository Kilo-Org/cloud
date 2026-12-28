import { z } from 'zod';
import { ipv4MappedAddress, parseIPv6 } from '@kilocode/worker-utils/client-geo';

/** A client address as the Cloudflare edge gives it in `CF-Connecting-IP`. */
export const ClientAddressSchema = z.union([z.ipv4(), z.ipv6()]);

/**
 * The IPv4 address an IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) carries, or the address itself
 * for any other valid address.
 */
export function unmappedAddress(address: string): string {
  if (!address.includes(':')) return address;
  const hextets = parseIPv6(address);
  return (hextets !== null && ipv4MappedAddress(hextets)) || address;
}
