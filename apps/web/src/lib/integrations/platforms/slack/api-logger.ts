import 'server-only';
import { LogLevel, type Logger } from '@slack/web-api';

const severity: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

// Slack's SDK can log arbitrary response metadata even at warn and error levels.
export function createSlackApiLogger(): Logger {
  let level: LogLevel | undefined;
  let name = 'Slack Web API';
  const enabled = (messageLevel: LogLevel) =>
    severity[messageLevel] <= severity[level ?? LogLevel.INFO];

  return {
    getLevel: () => level ?? LogLevel.INFO,
    setLevel: value => {
      level = value;
    },
    setName: value => {
      name = value;
    },
    debug: () => {
      if (enabled(LogLevel.DEBUG)) console.debug(`${name}: diagnostic`);
    },
    info: () => {
      if (enabled(LogLevel.INFO)) console.info(`${name}: event`);
    },
    warn: () => {
      if (enabled(LogLevel.WARN)) console.warn(`${name}: warning`);
    },
    error: () => console.error(`${name}: error`),
  };
}
