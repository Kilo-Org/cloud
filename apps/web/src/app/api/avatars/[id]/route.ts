import { user_avatars } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { type NextRequest, NextResponse } from 'next/server';
import { isAllowedAvatarContentType, isValidAvatarId } from '@/lib/user/avatar';

const NOT_FOUND_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  if (!isValidAvatarId(id)) {
    return new NextResponse(null, { status: 404, headers: NOT_FOUND_HEADERS });
  }

  const avatar = await db.query.user_avatars.findFirst({
    where: eq(user_avatars.id, id),
    columns: {
      content_type: true,
      data_base64: true,
    },
  });

  if (!avatar || !isAllowedAvatarContentType(avatar.content_type)) {
    return new NextResponse(null, { status: 404, headers: NOT_FOUND_HEADERS });
  }

  const bytes = Buffer.from(avatar.data_base64, 'base64');
  if (bytes.byteLength === 0) {
    return new NextResponse(null, { status: 404, headers: NOT_FOUND_HEADERS });
  }

  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': avatar.content_type,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}
