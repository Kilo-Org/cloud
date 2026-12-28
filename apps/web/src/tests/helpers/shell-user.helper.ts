import type { User } from '@kilocode/db/schema';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

/**
 * A complete `kilocode_users` row for unit tests.
 *
 * Tests that mock `findUserById` or a session reader need the full select
 * shape, so this factory starts from the shared user defaults and overrides
 * only the fields that differ for shell tests.
 */
export function shellUser(id: string): User {
  return defineTestUser({
    id,
    google_user_email: `${id}@example.test`,
    google_user_name: 'Shell Test User',
    google_user_image_url: '',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    hosted_domain: null,
    stripe_customer_id: `cus_${id}`,
    app_store_account_token: '00000000-0000-4000-8000-000000000010',
    has_validation_stytch: null,
    user_numeric_id: 1,
  });
}
