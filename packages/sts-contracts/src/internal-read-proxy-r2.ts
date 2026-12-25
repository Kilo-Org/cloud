import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';
import internalReadProxyCliContract from './internal-read-proxy-cli';
import { InternalReadProxyR2BucketSchema } from './internal-read-proxy-r2-buckets';

export * from './internal-read-proxy-r2-buckets';

export const INTERNAL_READ_PROXY_R2_DEFAULT_GET_LENGTH =
  internalReadProxyCliContract.bounds.r2.defaultGetLength;
export const INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH =
  internalReadProxyCliContract.bounds.r2.maxGetLength;
export const INTERNAL_READ_PROXY_R2_DEFAULT_LIST_LIMIT =
  internalReadProxyCliContract.bounds.r2.defaultListLimit;
export const INTERNAL_READ_PROXY_R2_MAX_LIST_LIMIT =
  internalReadProxyCliContract.bounds.r2.maxListLimit;

// In Unicode mode the surrogate range matches only lone surrogates, which cannot encode a key.
// eslint-disable-next-line no-control-regex -- reject control characters in R2 paths
const INVALID_PATH_CHAR = /[\u0000-\u001f\u007f\ud800-\udfff]/u;
const encoder = new TextEncoder();
const SafePathTextSchema = z
  .string()
  .max(1024)
  .refine(text => !INVALID_PATH_CHAR.test(text));

export const R2KeySchema = SafePathTextSchema.refine(
  key =>
    key.length > 0 &&
    encoder.encode(key).byteLength <= 1024 &&
    !key.split('/').some(segment => segment === '.' || segment === '..'),
  'Keys must be 1–1024 UTF-8 bytes and must not contain dot segments'
);

export const InternalReadProxyR2ListRequestSchema = z.strictObject({
  bucket: InternalReadProxyR2BucketSchema,
  prefix: SafePathTextSchema.optional(),
  delimiter: z.literal('/').optional(),
  cursor: z.string().max(1024).optional(),
  limit: z
    .number()
    .int()
    .min(internalReadProxyCliContract.bounds.r2.minListLimit)
    .max(internalReadProxyCliContract.bounds.r2.maxListLimit)
    .optional(),
});
export type InternalReadProxyR2ListRequest = z.infer<typeof InternalReadProxyR2ListRequestSchema>;

export const InternalReadProxyR2HeadRequestSchema = z.strictObject({
  bucket: InternalReadProxyR2BucketSchema,
  key: R2KeySchema,
});
export type InternalReadProxyR2HeadRequest = z.infer<typeof InternalReadProxyR2HeadRequestSchema>;

export const InternalReadProxyR2GetRequestSchema = z.strictObject({
  bucket: InternalReadProxyR2BucketSchema,
  key: R2KeySchema,
  offset: z.number().int().nonnegative().optional(),
  length: z.number().int().min(1).max(INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH).optional(),
});
export type InternalReadProxyR2GetRequest = z.infer<typeof InternalReadProxyR2GetRequestSchema>;

const ResultShape = {
  status: z.literal('ok'),
  bucket: InternalReadProxyR2BucketSchema,
  durationMs: z.number().nonnegative(),
};
const ObjectMetadataShape = {
  key: z.string(),
  size: z.number().int().nonnegative(),
  etag: z.string(),
  uploaded: z.iso.datetime(),
};

export const InternalReadProxyR2ListResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    ...ResultShape,
    objects: z
      .array(z.strictObject(ObjectMetadataShape))
      .max(internalReadProxyCliContract.bounds.r2.maxListLimit),
    prefixes: z.array(z.string()).max(internalReadProxyCliContract.bounds.r2.maxListLimit),
    nextCursor: z.string().max(1024).nullable(),
    truncated: z.boolean(),
  }),
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyR2ListResult = z.infer<typeof InternalReadProxyR2ListResultSchema>;

export const InternalReadProxyR2HeadResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...ResultShape, ...ObjectMetadataShape, contentType: z.string() }),
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyR2HeadResult = z.infer<typeof InternalReadProxyR2HeadResultSchema>;

export const InternalReadProxyR2GetResultSchema = z.discriminatedUnion('status', [
  z
    .strictObject({
      ...ResultShape,
      key: R2KeySchema,
      size: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
      length: z.number().int().nonnegative().max(INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH),
      contentType: z.string(),
      bodyBase64: z
        .string()
        .max(Math.ceil(INTERNAL_READ_PROXY_R2_MAX_GET_LENGTH / 3) * 4)
        .pipe(z.string().regex(/^[A-Za-z0-9+/]*={0,2}(?![\s\S])/)),
    })
    .superRefine(({ bodyBase64, length }, ctx) => {
      const padding = bodyBase64.endsWith('==') ? 2 : bodyBase64.endsWith('=') ? 1 : 0;
      const decodedLength = (bodyBase64.length / 4) * 3 - padding;
      if (bodyBase64.length % 4 !== 0 || decodedLength !== length) {
        ctx.addIssue({
          code: 'custom',
          path: ['bodyBase64'],
          message: 'Decoded body length does not match length',
        });
      }
    }),
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyR2GetResult = z.infer<typeof InternalReadProxyR2GetResultSchema>;
