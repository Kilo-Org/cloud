export class KFactoryConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'KFactoryConfigurationError';
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}
