import { NextResponse } from 'next/server';
import { resolveApiUser, type ApiUser } from '@/lib/user/api-user';

export async function GET(): Promise<NextResponse<{ error: string } | ApiUser>> {
  const resolution = await resolveApiUser();

  if (resolution.authFailedResponse) {
    return resolution.authFailedResponse;
  }

  return NextResponse.json(resolution.user);
}
