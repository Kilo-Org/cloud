#!/usr/bin/env bash
set -euo pipefail

# Provision the GCP Cloud KMS CryptoKeys that wrap Kilo's Postgres envelope DEKs.
#
# Idempotent: an existing keyring, CryptoKey, or IAM binding is left unchanged,
# so a re-run converges without rotating or rewriting anything. A reused key is
# re-validated, including its purpose, protection level, rotation schedule,
# usable primary version, and effective IAM bindings.
#
# Usage:
#   KILO_GCP_PROJECT=<project> \
#   WEB_SA_EMAIL=<web service account> \
#   GIT_TOKEN_SERVICE_SA_EMAIL=<git-token-service service account> \
#   CLOUD_AGENT_NEXT_SA_EMAIL=<cloud-agent-next service account> \
#   scripts/security/setup-gcp-kms-envelopes.sh
#
#   DRY_RUN=1 ... scripts/security/setup-gcp-kms-envelopes.sh   # offline plan
#
# The keys serve only Kilo-owned envelope encryption. Customer BYOK stays in AWS
# KMS and must never be added to this keyring (`Q24`).

PROJECT="${KILO_GCP_PROJECT:?set KILO_GCP_PROJECT to the project that owns the keyring}"
LOCATION="${KILO_KMS_LOCATION:-europe-west3}"
KEYRING="${KILO_KMS_KEYRING:-kilo-envelopes}"
ROTATION_PERIOD="90d"
ROTATION_SECONDS="7776000s"

WEB_SA_EMAIL="${WEB_SA_EMAIL:-}"
GIT_TOKEN_SERVICE_SA_EMAIL="${GIT_TOKEN_SERVICE_SA_EMAIL:-}"
CLOUD_AGENT_NEXT_SA_EMAIL="${CLOUD_AGENT_NEXT_SA_EMAIL:-}"
# Set to 1 once git-token-service refreshes rotated SCM tokens in place.
GIT_TOKEN_SERVICE_REFRESH_WRITES="${GIT_TOKEN_SERVICE_REFRESH_WRITES:-0}"

KEYS=(scm-oauth slack-oauth byoc-credentials cloud-agent-env)

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

require_service_account() {
  local name="$1" value="$2"
  [ -n "$value" ] || fail "$name is required before any resource is written"
}

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

require_service_account WEB_SA_EMAIL "$WEB_SA_EMAIL"
require_service_account GIT_TOKEN_SERVICE_SA_EMAIL "$GIT_TOKEN_SERVICE_SA_EMAIL"
require_service_account CLOUD_AGENT_NEXT_SA_EMAIL "$CLOUD_AGENT_NEXT_SA_EMAIL"

WEB_SA_LOWER="$(lower "$WEB_SA_EMAIL")"
GIT_TOKEN_SERVICE_SA_LOWER="$(lower "$GIT_TOKEN_SERVICE_SA_EMAIL")"
CLOUD_AGENT_NEXT_SA_LOWER="$(lower "$CLOUD_AGENT_NEXT_SA_EMAIL")"

[ "$WEB_SA_LOWER" != "$GIT_TOKEN_SERVICE_SA_LOWER" ] ||
  fail "WEB_SA_EMAIL and GIT_TOKEN_SERVICE_SA_EMAIL must be distinct"
[ "$WEB_SA_LOWER" != "$CLOUD_AGENT_NEXT_SA_LOWER" ] ||
  fail "WEB_SA_EMAIL and CLOUD_AGENT_NEXT_SA_EMAIL must be distinct"
[ "$GIT_TOKEN_SERVICE_SA_LOWER" != "$CLOUD_AGENT_NEXT_SA_LOWER" ] ||
  fail "GIT_TOKEN_SERVICE_SA_EMAIL and CLOUD_AGENT_NEXT_SA_EMAIL must be distinct"

case "$GIT_TOKEN_SERVICE_REFRESH_WRITES" in
  0 | 1) ;;
  *) fail "GIT_TOKEN_SERVICE_REFRESH_WRITES must be 0 or 1" ;;
esac

next_rotation_time() {
  local value
  if value="$(date -u -v+90d '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null)"; then
    printf '%s' "$value"
  else
    date -u -d '+90 days' '+%Y-%m-%dT%H:%M:%SZ'
  fi
}

print_plan() {
  local next_rotation="$1"
  echo "DRY_RUN: no gcloud call will be made"
  echo "gcloud kms keyrings create $KEYRING --project=$PROJECT --location=$LOCATION --quiet"
  local key
  for key in "${KEYS[@]}"; do
    echo "gcloud kms keys create $key --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --purpose=encryption --rotation-period=$ROTATION_PERIOD --next-rotation-time=$next_rotation --quiet"
  done
  for key in "${KEYS[@]}"; do
    echo "gcloud kms keys add-iam-policy-binding $key --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$WEB_SA_EMAIL --role=roles/cloudkms.cryptoKeyEncrypter --quiet"
  done
  echo "gcloud kms keys add-iam-policy-binding scm-oauth --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$GIT_TOKEN_SERVICE_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  echo "gcloud kms keys add-iam-policy-binding byoc-credentials --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$CLOUD_AGENT_NEXT_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  echo "gcloud kms keys add-iam-policy-binding cloud-agent-env --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$CLOUD_AGENT_NEXT_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
    echo "gcloud kms keys add-iam-policy-binding scm-oauth --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$GIT_TOKEN_SERVICE_SA_EMAIL --role=roles/cloudkms.cryptoKeyEncrypter --quiet"
  fi
  echo "After creation: validate purpose, protection level, rotation schedule, primary version, and effective IAM."
}

NEXT_ROTATION_TIME="$(next_rotation_time)"

if [ "${DRY_RUN:-0}" = "1" ]; then
  print_plan "$NEXT_ROTATION_TIME"
  exit 0
fi

keyring_exists() {
  gcloud kms keyrings describe "$KEYRING" \
    --project="$PROJECT" --location="$LOCATION" >/dev/null 2>&1
}

key_exists() {
  gcloud kms keys describe "$1" \
    --project="$PROJECT" --location="$LOCATION" --keyring="$KEYRING" >/dev/null 2>&1
}

ensure_keyring() {
  if keyring_exists; then
    echo "keyring exists: $LOCATION/$KEYRING"
    return 0
  fi
  gcloud kms keyrings create "$KEYRING" \
    --project="$PROJECT" --location="$LOCATION" --quiet
}

ensure_key() {
  local key="$1"
  if key_exists "$key"; then
    echo "key exists: $key"
    return 0
  fi
  gcloud kms keys create "$key" \
    --project="$PROJECT" \
    --location="$LOCATION" \
    --keyring="$KEYRING" \
    --purpose=encryption \
    --rotation-period="$ROTATION_PERIOD" \
    --next-rotation-time="$NEXT_ROTATION_TIME" \
    --quiet
}

# A reused key must still be the key this script would have created. Validate it
# before any IAM binding is added or verified.
assert_key_config() {
  local key="$1" described purpose protection rotation primary
  described="$(gcloud kms keys describe "$key" \
    --project="$PROJECT" --location="$LOCATION" --keyring="$KEYRING" \
    --format='value(purpose,versionTemplate.protectionLevel,rotationPeriod,primary.state)')"
  IFS=$'\t' read -r purpose protection rotation primary <<<"$described"

  [ "$purpose" = "ENCRYPT_DECRYPT" ] ||
    fail "$key has purpose $purpose, expected ENCRYPT_DECRYPT"
  case "$protection" in
    SOFTWARE | "") ;;
    *) fail "$key has protection level $protection, expected SOFTWARE" ;;
  esac
  [ "$rotation" = "$ROTATION_SECONDS" ] ||
    fail "$key has rotation period ${rotation:-none}, expected $ROTATION_SECONDS; run: gcloud kms keys set-rotation-schedule $key --rotation-period=$ROTATION_PERIOD --project=$PROJECT --location=$LOCATION --keyring=$KEYRING"
  [ "$primary" = "ENABLED" ] ||
    fail "$key has no usable primary CryptoKeyVersion (state ${primary:-none})"
}

assert_binding() {
  local key="$1" role="$2" member="$3" policy
  policy="$(gcloud kms keys get-iam-policy "$key" \
    --project="$PROJECT" --location="$LOCATION" --keyring="$KEYRING" \
    --format='flatten(bindings)')"
  if ! printf '%s\n' "$policy" | awk -v role="$role" -v member="serviceAccount:$member" '
    $1 ~ /\.role$/ { current = $2 }
    $1 ~ /\.members(\[|$)/ { if (current == role && $2 == member) found = 1 }
    END { exit(found ? 0 : 1) }
  '; then
    fail "$key is missing $role for serviceAccount:$member after binding"
  fi
}

bind_key() {
  local key="$1" role="$2" member="$3"
  gcloud kms keys add-iam-policy-binding "$key" \
    --project="$PROJECT" \
    --location="$LOCATION" \
    --keyring="$KEYRING" \
    --member="serviceAccount:$member" \
    --role="$role" \
    --quiet
  assert_binding "$key" "$role" "$member"
}

ensure_keyring
for key in "${KEYS[@]}"; do
  ensure_key "$key"
done

for key in "${KEYS[@]}"; do
  assert_key_config "$key"
done

# The web deployment is encrypt-only on every key: it may write new credentials
# but cannot read existing SCM, BYOC, or agent-environment rows.
for key in "${KEYS[@]}"; do
  bind_key "$key" roles/cloudkms.cryptoKeyEncrypter "$WEB_SA_EMAIL"
done

# Decrypt-only principals: each Worker gets exactly the keys its requests read.
# slack-oauth has no decrypter yet: the Slack client still runs in apps/web.
# Move that client to a Worker, or record a reviewed scoped exception, before
# switching the slack_oauth_credentials writer.
bind_key scm-oauth roles/cloudkms.cryptoKeyDecrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
bind_key byoc-credentials roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
bind_key cloud-agent-env roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"

# git-token-service refreshes rotated SCM tokens in place, so switching either
# SCM table requires its write authority or a write-through path in web.
if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
  bind_key scm-oauth roles/cloudkms.cryptoKeyEncrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
fi

echo "Cloud KMS envelope keys in $LOCATION/$KEYRING:"
for key in "${KEYS[@]}"; do
  echo "  $key"
done
