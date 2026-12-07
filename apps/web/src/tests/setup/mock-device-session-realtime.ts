jest.mock('@/lib/auth/device-session-realtime', () => ({
  ...jest.requireActual('@/lib/auth/device-session-realtime'),
  closeBlockedAccounts: jest.fn(async () => ({ 'session-ingest': 0, 'event-service': 0 })),
  scheduleDeviceSessionRealtimeClose: jest.fn(async () => {}),
}));
