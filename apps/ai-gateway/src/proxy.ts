import { NextResponse } from 'next/server';

export function proxy() {
  if (process.env.VERCEL_TARGET_ENV === 'staging') {
    return new Response('The staging Vercel target is retired', { status: 503 });
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/:path*'],
};
