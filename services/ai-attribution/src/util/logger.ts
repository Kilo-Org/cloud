import { WorkersLogger } from 'workers-tagged-logger';

export type LogTags = {
  source?: string;
  traceId?: string;
};

export const logger = new WorkersLogger<LogTags>({
  minimumLogLevel: 'debug',
});
