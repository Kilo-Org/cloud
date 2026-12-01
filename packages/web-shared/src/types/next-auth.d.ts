// This only appears unused, but it is required to properly augment the JWT type
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { Session, JWT } from 'next-auth';
import type { GuidedWorkosBinding } from '../lib/uts-bff/guided-method-key';

declare module 'next-auth' {
  interface JWT {
    iat: number;
    exp: number;
    sub: string;
    kiloUserId: string;
    pepper?: string | null;
    webSessionPepper?: string | null;
    /**
     * Random per-session identifier minted only when a sign-in JWT is created.
     * Always server-only: it is read by `getServerSession` and must never be
     * serialized into the browser `/api/auth/session` response.
     */
    webSessionId?: string;
    version: number;
    isNewUser?: boolean;
    isAdmin: boolean;
    authProvider?: string;
    guidedMethodKey?: string;
    guidedWorkos?: GuidedWorkosBinding;
    authenticatedAt?: number;
    ssoSourceOrganizationId?: string;
  }
  interface Session {
    kiloUserId: string;
    webSessionPepper?: string | null;
    /** Server-only; stripped from the browser `/api/auth/session` response. */
    webSessionId?: string;
    isNewUser: boolean;
    isAdmin: boolean; //also probably not a good idea; no reason to trust this over in-db state and we need that anyhow.
    authProvider?: string;
    authenticatedAt?: number;
    ssoSourceOrganizationId?: string;
    user: {
      //This object should be removed.  All of it is derived from in-db state, and it might be out of date.
      id: string;
      name: string;
      email: string;
      image?: string | null;
    };
  }
}

// This only appears unused, but it is required to properly augment the JWTPayload type
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { JwtPayload } from 'jsonwebtoken';

declare module 'jsonwebtoken' {
  interface JwtPayload {
    sub: string;
    exp: number;
    kiloUserId: string;
    version: number;
  }
}
