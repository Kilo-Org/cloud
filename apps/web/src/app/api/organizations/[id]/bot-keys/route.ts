import { NextResponse } from 'next/server';
import { manageAccountCredential } from '@kilocode/web-shared/lib/uts-bff/credential-management';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  const { id: orgId } = await params;
  return manageAccountCredential(request, { kind: 'bot', orgId }, { action: 'list' });
}

export async function POST(request: Request, { params }: Context) {
  const { id: orgId } = await params;
  const body = await request
    .clone()
    .json()
    .catch(() => null);
  const botUserId =
    body && typeof body === 'object' && 'bot_user_id' in body
      ? (body as { bot_user_id?: unknown }).bot_user_id
      : undefined;
  if (typeof botUserId !== 'string' || !botUserId.startsWith('bot-sa-')) {
    return NextResponse.json(
      { error: 'invalid_request', error_description: 'bot_user_id is required' },
      { status: 400 }
    );
  }
  return manageAccountCredential(request, { kind: 'bot', orgId }, { action: 'create' });
}
