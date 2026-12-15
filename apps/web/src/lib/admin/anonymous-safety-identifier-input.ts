import * as z from 'zod';

export const anonymousSafetyIdentifierInput = z
  .string()
  .trim()
  .pipe(
    z.union([
      z.ipv4(),
      z.ipv6(),
      z
        .string()
        .regex(/^[0-9a-f]{64}$/i)
        .toLowerCase(),
      // Preserve case and accept both standard and URL-safe Base64, with or without padding.
      z
        .string()
        .regex(/^[A-Za-z0-9+/_-]{43}=?$/)
        .transform(value => value.replaceAll('-', '+').replaceAll('_', '/').padEnd(44, '=')),
    ])
  );
