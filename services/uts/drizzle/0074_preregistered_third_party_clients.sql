SET LOCAL ROLE uts_owner;
--> statement-breakpoint
WITH registrations(slug, name) AS (
  VALUES ('omp', 'oh-my-pi'), ('opencode', 'OpenCode'),
         ('openclaw', 'OpenClaw'), ('hermes', 'Hermes Agent')
), clients AS (
  SELECT 'https://uts.kiloapps.io/oauth/clients/' || slug AS id, name,
         ARRAY['http://127.0.0.1:49152/callback']::text[] AS callbacks
  FROM registrations
)
INSERT INTO uts.third_party_clients
  (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
SELECT id, name, callbacks, jsonb_build_object(
  'client_id', id, 'client_name', name, 'redirect_uris', callbacks,
  'token_endpoint_auth_method', 'none',
  'response_types', jsonb_build_array('code'),
  'grant_types', jsonb_build_array(
    'authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'
  )
), now(), 'infinity'::timestamptz
FROM clients;