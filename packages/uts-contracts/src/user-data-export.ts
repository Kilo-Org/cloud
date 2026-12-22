import { STS_USER_DATA_EXPORT_DISPATCH } from '@kilocode/sts-contracts/service-names';

/**
 * The canonical user-data-export internal route contract: paths, UTS scopes, and the session/
 * organization requirements shared by the Export Worker, its UTS route mapper, the UTS scope
 * registry, and the web BFF client.
 */
export const USER_DATA_EXPORT_AUDIENCE = STS_USER_DATA_EXPORT_DISPATCH.audience;

export const USER_DATA_EXPORT_DISPATCH_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.dispatch` as const;
export const USER_DATA_EXPORT_DOWNLOAD_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.download` as const;

export const USER_DATA_EXPORT_UTS_ROUTES = {
  dispatch: {
    path: '/internal/exports/dispatch',
    scope: USER_DATA_EXPORT_DISPATCH_SCOPE,
    requiresSession: true,
    org: 'forbidden',
  },
  download: {
    path: '/internal/exports/download',
    scope: USER_DATA_EXPORT_DOWNLOAD_SCOPE,
    requiresSession: true,
    org: 'forbidden',
  },
} as const;

export type UserDataExportUtsRouteName = keyof typeof USER_DATA_EXPORT_UTS_ROUTES;
