if (process.env.VERCEL && process.env.VERCEL_TARGET_ENV === 'staging') {
  throw new Error('The staging Vercel target is retired and cannot be built.');
}

export const config = {
  buildCommand: 'pnpm run build',
  regions: ['fra1', 'sfo1'],
  skipMiddlewareRequestBody: true,
};
