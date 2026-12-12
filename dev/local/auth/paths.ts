import { fileURLToPath, URL } from 'node:url';

export const authDir = fileURLToPath(new URL('../../../.wrangler/dev-auth/', import.meta.url));
export const stsOrigin = 'http://localhost:8825';
export const managerOrigin = 'http://localhost:8826';
export const utsOrigin = 'http://localhost:8800';
export const feedOrigin = 'http://localhost:8801';
export const identityDbPort = 55432;
