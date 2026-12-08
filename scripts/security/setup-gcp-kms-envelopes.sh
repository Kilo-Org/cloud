#!/usr/bin/env bash
set -euo pipefail

# Provision the GCP Cloud KMS CryptoKeys that wrap Kilo's Postgres envelope DEKs.
#
# Idempotent: an existing keyring, CryptoKey, or IAM binding is left unchanged,
# so a re-run converges without rotating or rewriting anything. A reused key is
# re-validated, including its purpose, protection level, rotation schedule,
# usable primary version, and effective IAM.
#
# Required:
#   KILO_GCP_PROJECT, WEB_SA_EMAIL, GIT_TOKEN_SERVICE_SA_EMAIL,
#   CLOUD_AGENT_NEXT_SA_EMAIL
#
# Optional:
#   KILO_KMS_LOCATION (default europe-west3)
#   KILO_KMS_KEYRING (default kilo-envelopes)
#   GIT_TOKEN_SERVICE_REFRESH_WRITES=1 grants the SCM encrypter prerequisite
#   VERIFY_EFFECTIVE_IAM=0 skips the impersonated permission check after
#     manually verifying project-level IAM (a key policy cannot see inherited
#     roles); see the warning the script prints.
#   DRY_RUN=1 prints the plan and makes no gcloud call.
#
# The keys serve only Kilo-owned envelope encryption. Customer BYOK stays in AWS
# KMS and must never be added to this keyring (`Q24`).

PROJECT="${KILO_GCP_PROJECT:?set KILO_GCP_PROJECT to the project that owns the keyring}"
LOCATION="${KILO_KMS_LOCATION:-europe-west3}"
KEYRING="${KILO_KMS_KEYRING:-kilo-envelopes}"
ROTATION_PERIOD="90d"
ROTATION_SECONDS="7776000s"
ENCRYPT_PERMISSION="cloudkms.cryptoKeyVersions.useToEncrypt"
DECRYPT_PERMISSION="cloudkms.cryptoKeyVersions.useToDecrypt"

WEB_SA_EMAIL="${WEB_SA_EMAIL:-}"
GIT_TOKEN_SERVICE_SA_EMAIL="${GIT_TOKEN_SERVICE_SA_EMAIL:-}"
CLOUD_AGENT_NEXT_SA_EMAIL="${CLOUD_AGENT_NEXT_SA_EMAIL:-}"
GIT_TOKEN_SERVICE_REFRESH_WRITES="${GIT_TOKEN_SERVICE_REFRESH_WRITES:-0}"
VERIFY_EFFECTIVE_IAM="${VERIFY_EFFECTIVE_IAM:-1}"

SERVICE_ACCOUNT_PATTERN='^[^@[:space:]]+@[^@[:space:]]+\.iam\.gserviceaccount\.com$'

KEYS=(scm-oauth slack-oauth byoc-credentials cloud-agent-env)

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

require_service_account() {
  local name="$1" value="$2"
  [ -n "$value" ] || fail "$name is required before any resource is written"
  if ! [[ "$value" =~ $SERVICE_ACCOUNT_PATTERN ]]; then
    fail "$name must be a service account email ending in .iam.gserviceaccount.com"
  fi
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

case "$VERIFY_EFFECTIVE_IAM" in
  0 | 1) ;;
  *) fail "VERIFY_EFFECTIVE_IAM must be 0 or 1" ;;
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
  if [ "$VERIFY_EFFECTIVE_IAM" = "1" ]; then
    echo "Then verify effective allow/deny with gcloud kms keys test-iam-permissions --impersonate-service-account"
  else
    echo "VERIFY_EFFECTIVE_IAM=0: effective permission checks are skipped"
  fi
  echo "Then validate purpose, protection level, rotation schedule, primary version, and direct bindings."
}

NEXT_ROTATION_TIME="$(next_rotation_time)"

if [ "${DRY_RUN:-0}" = "1" ]; then
  print_plan "$NEXT_ROTATION_TIME"
  exit 0
fi

command -v python3 >/dev/null 2>&1 ||
  fail "python3 is required to parse Cloud KMS IAM policy JSON"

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

kms_key_flags() {
  printf '%s\n' "--project=$PROJECT" "--location=$LOCATION" "--keyring=$KEYRING"
}

# Match one role and one member inside the same binding object of the key's
# effective policy JSON. A flattened listing cannot prove that pairing.
binding_present() {
  local key="$1" role="$2" member="$3" policy
  policy="$(gcloud kms keys get-iam-policy "$key" \
    --project="$PROJECT" --location="$LOCATION" --keyring="$KEYRING" \
    --format=json)"
  printf '%s' "$policy" | python3 -c '
import json
import sys

policy = json.load(sys.stdin)
role, member = sys.argv[1], sys.argv[2]
for binding in policy.get("bindings") or []:
    if binding.get("role") == role and member in (binding.get("members") or []):
        sys.exit(0)
sys.exit(1)
' "$role" "serviceAccount:$member"
}

assert_binding() {
  local key="$1" role="$2" member="$3"
  if ! binding_present "$key" "$role" "$member"; then
    fail "$key is missing $role for serviceAccount:$member"
  fi
}

assert_no_binding() {
  local key="$1" role="$2" member="$3"
  if binding_present "$key" "$role" "$member"; then
    fail "$key grants forbidden $role to serviceAccount:$member"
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

# Ask Cloud KMS, as the principal itself, whether one operation is allowed.
# This catches project-level inherited roles that a key policy does not show.
assert_effective_permission() {
  local key="$1" member="$2" permission="$3" expectation="$4" result
  if ! result="$(gcloud kms keys test-iam-permissions "$key" \
    --project="$PROJECT" --location="$LOCATION" --keyring="$KEYRING" \
    --permissions="$permission" \
    --impersonate-service-account="$member" \
    --format=json 2>/dev/null)"; then
    fail "cannot test effective $permission as serviceAccount:$member on $key; grant the operator iam.serviceAccounts.getAccessToken or set VERIFY_EFFECTIVE_IAM=0 after manually checking project-level IAM"
  fi

  if printf '%s' "$result" | python3 -c '
import json
import sys

permitted = set(json.load(sys.stdin).get("permissions") or [])
sys.exit(0 if sys.argv[1] in permitted else 1)
' "$permission"; then
    printf '  allowed: %s %s %s\n' "$permission" "$key" "$member"
  else
    printf '  denied:  %s %s %s\n' "$permission" "$key" "$member"
    [ "$expectation" = "denied" ] && return 0
    fail "$member is not allowed $permission on $key"
  fi
  [ "$expectation" = "allowed" ] ||
    fail "$member is allowed forbidden $permission on $key"
}

print_effective_iam_guidance() {
  cat <<EOF
WARNING: effective IAM was not checked. A key policy cannot see project-level
inherited roles. Verify all of the following by impersonation before rollout:
  WEB (all keys): $ENCRYPT_PERMISSION allowed, $DECRYPT_PERMISSION denied
  GIT TOKEN SERVICE (scm-oauth): $DECRYPT_PERMISSION allowed,
    $ENCRYPT_PERMISSION $([ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ] && echo allowed || echo denied)
  CLOUD AGENT NEXT (byoc-credentials, cloud-agent-env): $DECRYPT_PERMISSION allowed,
    $ENCRYPT_PERMISSION denied
Example:
  gcloud kms keys test-iam-permissions <key> --permissions=$DECRYPT_PERMISSION \\
    --impersonate-service-account=<service-account> $(kms_key_flags | tr '\n' ' ')
EOF
}

ensure_keyring
for key in "${KEYS[@]}"; do
  ensure_key "$key"
done

for key in "${KEYS[@]}"; do
  assert_key_config "$key"
done

# The web deployment is encrypt-only on every key: it may write new credentials
# but cannot read existing SCM, BYOC, or agent-environment rows. A reviewed
# Slack decrypter exception would make the forbidden check below fail, which is
# intentional: change this script in the same reviewed change.
for key in "${KEYS[@]}"; do
  bind_key "$key" roles/cloudkms.cryptoKeyEncrypter "$WEB_SA_EMAIL"
  assert_no_binding "$key" roles/cloudkms.cryptoKeyDecrypter "$WEB_SA_EMAIL"
done

# Decrypt-only principals: each Worker gets exactly the keys its requests read.
# slack-oauth has no decrypter yet: the Slack client still runs in apps/web.
bind_key scm-oauth roles/cloudkms.cryptoKeyDecrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
bind_key byoc-credentials roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
bind_key cloud-agent-env roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"

assert_no_binding byoc-credentials roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
assert_no_binding cloud-agent-env roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"

# git-token-service refreshes rotated SCM tokens in place, so switching either
# SCM table requires its write authority or a write-through path in web.
if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
  bind_key scm-oauth roles/cloudkms.cryptoKeyEncrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
else
  assert_no_binding scm-oauth roles/cloudkms.cryptoKeyEncrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
fi

if [ "$VERIFY_EFFECTIVE_IAM" = "1" ]; then
  for key in "${KEYS[@]}"; do
    assert_effective_permission "$key" "$WEB_SA_EMAIL" "$ENCRYPT_PERMISSION" allowed
    assert_effective_permission "$key" "$WEB_SA_EMAIL" "$DECRYPT_PERMISSION" denied
  done
  assert_effective_permission scm-oauth "$GIT_TOKEN_SERVICE_SA_EMAIL" "$DECRYPT_PERMISSION" allowed
  if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
    assert_effective_permission scm-oauth "$GIT_TOKEN_SERVICE_SA_EMAIL" "$ENCRYPT_PERMISSION" allowed
  else
    assert_effective_permission scm-oauth "$GIT_TOKEN_SERVICE_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
  fi
  assert_effective_permission byoc-credentials "$CLOUD_AGENT_NEXT_SA_EMAIL" "$DECRYPT_PERMISSION" allowed
  assert_effective_permission byoc-credentials "$CLOUD_AGENT_NEXT_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
  assert_effective_permission cloud-agent-env "$CLOUD_AGENT_NEXT_SA_EMAIL" "$DECRYPT_PERMISSION" allowed
  assert_effective_permission cloud-agent-env "$CLOUD_AGENT_NEXT_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
else
  print_effective_iam_guidance
fi

echo "Cloud KMS envelope keys in $LOCATION/$KEYRING:"
for key in "${KEYS[@]}"; do
  echo "  $key"
done
