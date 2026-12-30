/** A suite's device-token reader: a lazy `require` is not reachable by `vi.mock`. */
let deviceTokenReaderForTests: (() => Promise<string | null>) | null = null;

export function _setDevicePushTokenReaderForTests(
  reader: (() => Promise<string | null>) | null
): void {
  deviceTokenReaderForTests = reader;
}

/** The device's Expo push token, loaded lazily so pure tests never load the native module. */
export async function getDevicePushToken(): Promise<string | null> {
  try {
    if (deviceTokenReaderForTests !== null) {
      return await deviceTokenReaderForTests();
    }
    // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
    const { getDevicePushToken: read } = require('@/lib/notifications') as {
      getDevicePushToken: () => Promise<string | null>;
    };
    return await read();
  } catch {
    return null;
  }
}

/** One in-flight fallback token read shared by concurrent releases, cleared on settlement. */
let fallbackDeviceTokenRead: Promise<string | null> | null = null;

export async function readFallbackDeviceToken(): Promise<string | null> {
  if (fallbackDeviceTokenRead !== null) {
    return fallbackDeviceTokenRead;
  }
  const read = getDevicePushToken();
  fallbackDeviceTokenRead = read;
  try {
    return await read;
  } finally {
    if (fallbackDeviceTokenRead === read) {
      fallbackDeviceTokenRead = null;
    }
  }
}

export function _resetFallbackDeviceTokenReadForTests(): void {
  fallbackDeviceTokenRead = null;
}
