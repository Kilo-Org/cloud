import { AwsClient } from 'aws4fetch';

export type R2ClientConfig = {
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
};

export type R2SignedUrlOptions = {
  responseContentDisposition?: string;
  responseContentType?: string;
  /** Epoch milliseconds the signature is dated with; defaults to the signing moment. */
  signingTime?: number;
};

/** The `X-Amz-Date` form aws4fetch accepts: UTC to the second, e.g. `20260809T030320Z`. */
function signingDatetime(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/[-:]|\.\d{3}/g, '');
}

export type R2Client = {
  getSignedURL: (
    bucket: string,
    path: string,
    expiresIn?: number,
    options?: R2SignedUrlOptions
  ) => Promise<string>;
};

/**
 * Create an R2 client that generates presigned URLs for object access.
 */
export function createR2Client(config: R2ClientConfig): R2Client {
  const aws = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: 's3',
    region: 'auto',
  });

  return {
    async getSignedURL(
      bucket: string,
      path: string,
      expiresIn: number = 3600,
      options?: R2SignedUrlOptions
    ): Promise<string> {
      const url = new URL(`/${bucket}/${path}`, config.endpoint);
      url.searchParams.set('X-Amz-Expires', String(expiresIn));
      if (options?.responseContentDisposition) {
        url.searchParams.set('response-content-disposition', options.responseContentDisposition);
      }
      if (options?.responseContentType) {
        url.searchParams.set('response-content-type', options.responseContentType);
      }

      const signedRequest = await aws.sign(url.toString(), {
        method: 'GET',
        aws: {
          signQuery: true,
          ...(options?.signingTime === undefined
            ? {}
            : { datetime: signingDatetime(options.signingTime) }),
        },
      });

      return signedRequest.url;
    },
  };
}
