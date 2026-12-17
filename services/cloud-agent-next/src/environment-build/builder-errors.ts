/** A provider operation whose outcome is unknown; the coordinator retries it. */
export class BuilderRetryableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BuilderRetryableError';
  }
}

/** The pinned account no longer matches the credential row; this build cannot continue. */
export class BuilderTargetMismatchError extends Error {
  constructor() {
    super('The environment build target no longer matches its credential');
    this.name = 'BuilderTargetMismatchError';
  }
}

/** Persisted lifecycle state is unreadable; do not guess and risk a duplicate. */
export class BuilderStateInvalidError extends Error {
  constructor() {
    super('Environment builder lifecycle state is invalid');
    this.name = 'BuilderStateInvalidError';
  }
}

/** The build can no longer hold repository authority: it left `preparing`, or its allocation changed. */
export class BuildInactiveError extends Error {
  constructor() {
    super('Environment build is inactive');
    this.name = 'BuildInactiveError';
  }
}

/** A current build constraint changed after allocation. */
export type BuilderRefusal =
  | 'actor_unauthorized'
  | 'environment_deleted'
  | 'configuration_changed'
  | 'deadline'
  | 'unsupported';
