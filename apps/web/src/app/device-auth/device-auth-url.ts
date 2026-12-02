type AppModeOption = {
  app?: boolean;
};

function buildDeviceAuthPath(code: string, options: AppModeOption): string {
  const params = new URLSearchParams({ code });
  if (options.app) {
    params.set('app', '1');
  }
  return `/device-auth?${params.toString()}`;
}

export function buildDeviceAuthVerificationUrl(
  appUrl: string,
  code: string,
  options: AppModeOption = {}
): string {
  return `${appUrl}${buildDeviceAuthPath(code, options)}`;
}

function isDeviceAuthAppMode(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

export function getDeviceAuthAppModeFromRequestUrl(requestUrl: string): boolean {
  return isDeviceAuthAppMode(new URL(requestUrl).searchParams.get('app') ?? undefined);
}
