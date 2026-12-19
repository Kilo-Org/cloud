#!/usr/bin/env bash
set -euo pipefail
set +a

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
#   KILOCLAW_SA_EMAIL (default kilo-kms-kiloclaw@$KILO_GCP_PROJECT.iam.gserviceaccount.com)
#   KILOCLAW_REWRAP_WRITES=1 grants the kiloclaw-env encrypter prerequisite
#     once KiloClaw DO re-wrap writes are enabled (default 0 forbids it)
#   CLOUD_AGENT_NEXT_V1_WRITES=1 (default) grants cloud-agent-next the cloud-agent-env
#     encrypter its /v1 profile and environment writers seal with; 0 forbids it.
#   BYOC_BACKFILL_WRITES=1 temporarily grants cloud-agent-next the byoc-credentials
#     encrypter ONLY during Phase 4 backfill of legacy byoc_connections rows
#     (default 0 forbids it; revoke immediately after backfill and re-verify).
#   KILO_KMS_LOCATION (default europe-west3)
#   KILO_KMS_KEYRING (default kilo-envelopes)
#   MODE=provision (default) or verify-only (no key/binding writes)
#   GIT_TOKEN_SERVICE_REFRESH_WRITES=1 (default) grants git-token-service the scm-oauth
#     encrypter its refresh writers use; 0 forbids it
#   WEB_SLACK_OAUTH_DECRYPT_EXCEPTION=1 (default) grants the web deployment the
#     decrypter on slack-oauth only, for the Slack Web API client that still runs in
#     Web; 0 forbids it. Web stays denied decrypt on every other key either way.
#   VERIFY_EFFECTIVE_IAM=0 skips the impersonated permission matrix
#   IAM_PROPAGATION_TIMEOUT_SECONDS=60 bounds the post-grant convergence wait
#   DRY_RUN=1 prints the plan and makes no gcloud/curl call.
#
# Worker authentication: git-token-service, cloud-agent-next, and kiloclaw reach Cloud KMS
# keylessly through Cloudflare Workers `federated_credentials` (binding KMS_GCP,
# provider gcp). They exchange their Cloudflare OIDC token through the Workload
# Identity Pool `cloudflare-workers`, provider `kilo-federated`
# (projects/1000529458754/locations/global/workloadIdentityPools/cloudflare-workers/providers/kilo-federated,
# issuer https://oidc.cloudflare.com/accounts/e115e769bcdd4c3d66af59d3332cb394/federated,
# condition assertion.execution == 'deployed'). Each Worker's WIF subject holds
# roles/iam.workloadIdentityUser on its service account; no SA JSON key exists.
# kiloclaw's subject is worker:9889c4fa567048e3801f182a4f0f8972 on
# KILOCLAW_SA_EMAIL.
# This script does not manage the pool; it grants and verifies the KMS roles only.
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
KILOCLAW_SA_EMAIL="${KILOCLAW_SA_EMAIL:-kilo-kms-kiloclaw@${PROJECT}.iam.gserviceaccount.com}"
GIT_TOKEN_SERVICE_REFRESH_WRITES="${GIT_TOKEN_SERVICE_REFRESH_WRITES:-1}"
WEB_SLACK_OAUTH_DECRYPT_EXCEPTION="${WEB_SLACK_OAUTH_DECRYPT_EXCEPTION:-1}"
KILOCLAW_REWRAP_WRITES="${KILOCLAW_REWRAP_WRITES:-0}"
CLOUD_AGENT_NEXT_V1_WRITES="${CLOUD_AGENT_NEXT_V1_WRITES:-1}"
BYOC_BACKFILL_WRITES="${BYOC_BACKFILL_WRITES:-0}"
VERIFY_EFFECTIVE_IAM="${VERIFY_EFFECTIVE_IAM:-1}"
MODE="${MODE:-provision}"
IAM_PROPAGATION_TIMEOUT_SECONDS="${IAM_PROPAGATION_TIMEOUT_SECONDS:-60}"

SERVICE_ACCOUNT_PATTERN='^[^@[:space:]]+@[^@[:space:]]+\.iam\.gserviceaccount\.com$'

KEYS=(scm-oauth slack-oauth byoc-credentials cloud-agent-env kiloclaw-env)

# Never inherit a caller's exported value: a pre-set variable could carry an
# impersonated bearer token into every child gcloud/curl/python3 environment.
unset WEB_TOKEN GIT_TOKEN_SERVICE_TOKEN CLOUD_AGENT_NEXT_TOKEN KILOCLAW_TOKEN
unset token curl_config
declare +x WEB_TOKEN=""
declare +x GIT_TOKEN_SERVICE_TOKEN=""
declare +x CLOUD_AGENT_NEXT_TOKEN=""
declare +x KILOCLAW_TOKEN=""

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

fail_convergence() {
  printf 'error: %s\n' "$*" >&2
  exit 20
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
require_service_account KILOCLAW_SA_EMAIL "$KILOCLAW_SA_EMAIL"

WEB_SA_LOWER="$(lower "$WEB_SA_EMAIL")"
GIT_TOKEN_SERVICE_SA_LOWER="$(lower "$GIT_TOKEN_SERVICE_SA_EMAIL")"
CLOUD_AGENT_NEXT_SA_LOWER="$(lower "$CLOUD_AGENT_NEXT_SA_EMAIL")"
KILOCLAW_SA_LOWER="$(lower "$KILOCLAW_SA_EMAIL")"

[ "$WEB_SA_LOWER" != "$GIT_TOKEN_SERVICE_SA_LOWER" ] ||
  fail "WEB_SA_EMAIL and GIT_TOKEN_SERVICE_SA_EMAIL must be distinct"
[ "$WEB_SA_LOWER" != "$CLOUD_AGENT_NEXT_SA_LOWER" ] ||
  fail "WEB_SA_EMAIL and CLOUD_AGENT_NEXT_SA_EMAIL must be distinct"
[ "$GIT_TOKEN_SERVICE_SA_LOWER" != "$CLOUD_AGENT_NEXT_SA_LOWER" ] ||
  fail "GIT_TOKEN_SERVICE_SA_EMAIL and CLOUD_AGENT_NEXT_SA_EMAIL must be distinct"
for other in "$WEB_SA_LOWER" "$GIT_TOKEN_SERVICE_SA_LOWER" "$CLOUD_AGENT_NEXT_SA_LOWER"; do
  [ "$KILOCLAW_SA_LOWER" != "$other" ] ||
    fail "KILOCLAW_SA_EMAIL must be distinct from the other service accounts"
done

case "$GIT_TOKEN_SERVICE_REFRESH_WRITES" in
  0 | 1) ;;
  *) fail "GIT_TOKEN_SERVICE_REFRESH_WRITES must be 0 or 1" ;;
esac

case "$WEB_SLACK_OAUTH_DECRYPT_EXCEPTION" in
  0 | 1) ;;
  *) fail "WEB_SLACK_OAUTH_DECRYPT_EXCEPTION must be 0 or 1" ;;
esac

case "$KILOCLAW_REWRAP_WRITES" in
  0 | 1) ;;
  *) fail "KILOCLAW_REWRAP_WRITES must be 0 or 1" ;;
esac

case "$CLOUD_AGENT_NEXT_V1_WRITES" in
  0 | 1) ;;
  *) fail "CLOUD_AGENT_NEXT_V1_WRITES must be 0 or 1" ;;
esac

case "$BYOC_BACKFILL_WRITES" in
  0 | 1) ;;
  *) fail "BYOC_BACKFILL_WRITES must be 0 or 1" ;;
esac

case "$VERIFY_EFFECTIVE_IAM" in
  0 | 1) ;;
  *) fail "VERIFY_EFFECTIVE_IAM must be 0 or 1" ;;
esac

case "$MODE" in
  provision | verify-only) ;;
  *) fail "MODE must be provision or verify-only" ;;
esac

[[ "$IAM_PROPAGATION_TIMEOUT_SECONDS" =~ ^(0|[1-9][0-9]*)$ ]] ||
  fail "IAM_PROPAGATION_TIMEOUT_SECONDS must be a non-negative decimal integer"
[ "$IAM_PROPAGATION_TIMEOUT_SECONDS" -le 600 ] ||
  fail "IAM_PROPAGATION_TIMEOUT_SECONDS must be at most 600"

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
  echo "DRY_RUN: no gcloud or curl call will be made"
  if [ "$MODE" = "verify-only" ]; then
    echo "MODE=verify-only: would validate existing keys, direct bindings, and effective IAM"
    return 0
  fi
  echo "gcloud kms keyrings create $KEYRING --project=$PROJECT --location=$LOCATION --quiet"
  local key
  for key in "${KEYS[@]}"; do
    echo "gcloud kms keys create $key --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --purpose=encryption --rotation-period=$ROTATION_PERIOD --next-rotation-time=$next_rotation --quiet"
  done
  for key in "${KEYS[@]}"; do
    echo "gcloud kms keys add-iam-policy-binding $key --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$WEB_SA_EMAIL --role=roles/cloudkms.cryptoKeyEncrypter --quiet"
  done
  if [ "$WEB_SLACK_OAUTH_DECRYPT_EXCEPTION" = "1" ]; then
    echo "gcloud kms keys add-iam-policy-binding slack-oauth --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$WEB_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  fi
  echo "gcloud kms keys add-iam-policy-binding scm-oauth --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$GIT_TOKEN_SERVICE_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  echo "gcloud kms keys add-iam-policy-binding byoc-credentials --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$CLOUD_AGENT_NEXT_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  if [ "$BYOC_BACKFILL_WRITES" = "1" ]; then
    echo "gcloud kms keys add-iam-policy-binding byoc-credentials --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$CLOUD_AGENT_NEXT_SA_EMAIL --role=roles/cloudkms.cryptoKeyEncrypter --quiet"
  fi
  echo "gcloud kms keys add-iam-policy-binding cloud-agent-env --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$CLOUD_AGENT_NEXT_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  if [ "$CLOUD_AGENT_NEXT_V1_WRITES" = "1" ]; then
    echo "gcloud kms keys add-iam-policy-binding cloud-agent-env --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$CLOUD_AGENT_NEXT_SA_EMAIL --role=roles/cloudkms.cryptoKeyEncrypter --quiet"
  fi
  echo "gcloud kms keys add-iam-policy-binding kiloclaw-env --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$KILOCLAW_SA_EMAIL --role=roles/cloudkms.cryptoKeyDecrypter --quiet"
  if [ "$KILOCLAW_REWRAP_WRITES" = "1" ]; then
    echo "gcloud kms keys add-iam-policy-binding kiloclaw-env --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$KILOCLAW_SA_EMAIL --role=roles/cloudkms.cryptoKeyEncrypter --quiet"
  fi
  if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
    echo "gcloud kms keys add-iam-policy-binding scm-oauth --project=$PROJECT --location=$LOCATION --keyring=$KEYRING --member=serviceAccount:$GIT_TOKEN_SERVICE_SA_EMAIL --role=roles/cloudkms.cryptoKeyEncrypter --quiet"
  fi
  if [ "$VERIFY_EFFECTIVE_IAM" = "1" ]; then
    echo "Then POST :testIamPermissions for 4 principals x 5 keys x 2 operations, with bounded IAM propagation retry (${IAM_PROPAGATION_TIMEOUT_SECONDS}s)"
  else
    echo "VERIFY_EFFECTIVE_IAM=0: effective permission matrix is skipped"
  fi
  echo "Then validate purpose, protection level, rotation schedule, primary version, and direct bindings."
}

NEXT_ROTATION_TIME="$(next_rotation_time)"

if [ "${DRY_RUN:-0}" = "1" ]; then
  print_plan "$NEXT_ROTATION_TIME"
  exit 0
fi

for tool in curl python3 gcloud; do
  command -v "$tool" >/dev/null 2>&1 ||
    fail "$tool is required before any resource is written"
done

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

# Read and validate a key's IAM policy once. An API or JSON/schema failure
# returns its own code; callers abort instead of treating it as absence.
read_key_policy() {
  local key="$1" policy code=0
  if ! policy="$(gcloud kms keys get-iam-policy "$key" \
    --project="$PROJECT" --location="$LOCATION" --keyring="$KEYRING" \
    --format=json 2>/dev/null)"; then
    return 11
  fi
  printf '%s' "$policy" | python3 -c '
import json
import sys

try:
    policy = json.load(sys.stdin)
except Exception:
    sys.exit(13)
if not isinstance(policy, dict):
    sys.exit(14)
bindings = policy.get("bindings", [])
if not isinstance(bindings, list):
    sys.exit(14)
for binding in bindings:
    if not isinstance(binding, dict):
        sys.exit(14)
    members = binding.get("members", [])
    if not isinstance(members, list) or not all(isinstance(item, str) for item in members):
        sys.exit(14)
sys.exit(0)
' || code=$?
  [ "$code" -eq 0 ] || return "$code"
  printf '%s' "$policy"
}

# stdin: validated policy JSON. Exit 0 bound, 10 not bound, 13/14 invalid.
policy_binding_state() {
  python3 -c '
import json
import sys

try:
    policy = json.load(sys.stdin)
except Exception:
    sys.exit(13)
if not isinstance(policy, dict):
    sys.exit(14)
bindings = policy.get("bindings", [])
if not isinstance(bindings, list):
    sys.exit(14)
role, member = sys.argv[1], sys.argv[2]
for binding in bindings:
    if not isinstance(binding, dict):
        sys.exit(14)
    members = binding.get("members", [])
    if not isinstance(members, list) or not all(isinstance(item, str) for item in members):
        sys.exit(14)
    if binding.get("role") == role and member in members:
        sys.exit(0)
sys.exit(10)
' "$1" "serviceAccount:$2"
}

require_binding() {
  local policy="$1" key="$2" role="$3" member="$4" code=0
  printf '%s' "$policy" | policy_binding_state "$role" "$member" || code=$?
  case "$code" in
    0) ;;
    10) fail "$key is missing $role for serviceAccount:$member" ;;
    *) fail "cannot validate the IAM policy for $key (exit $code)" ;;
  esac
}

forbid_binding() {
  local policy="$1" key="$2" role="$3" member="$4" code=0
  printf '%s' "$policy" | policy_binding_state "$role" "$member" || code=$?
  case "$code" in
    0) fail "$key grants forbidden $role to serviceAccount:$member" ;;
    10) ;;
    *) fail "cannot validate the IAM policy for $key (exit $code)" ;;
  esac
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
}

# Mint one impersonated token per service account before any propagation clock
# starts. Tokens live about 60 minutes, so the whole matrix reuses them.
mint_kms_tokens() {
  local member token
  for member in "$WEB_SA_EMAIL" "$GIT_TOKEN_SERVICE_SA_EMAIL" "$CLOUD_AGENT_NEXT_SA_EMAIL" "$KILOCLAW_SA_EMAIL"; do
    { set +x; } 2>/dev/null
    if ! token="$(gcloud auth print-access-token \
      --impersonate-service-account="$member" 2>/dev/null)"; then
      fail "cannot mint an impersonated Cloud KMS token for serviceAccount:$member"
    fi
    case "$token" in
      *[[:space:]\"]*) fail "impersonated Cloud KMS token for serviceAccount:$member is not usable" ;;
    esac
    case "$member" in
      "$WEB_SA_EMAIL") WEB_TOKEN="$token" ;;
      "$GIT_TOKEN_SERVICE_SA_EMAIL") GIT_TOKEN_SERVICE_TOKEN="$token" ;;
      "$CLOUD_AGENT_NEXT_SA_EMAIL") CLOUD_AGENT_NEXT_TOKEN="$token" ;;
      "$KILOCLAW_SA_EMAIL") KILOCLAW_TOKEN="$token" ;;
    esac
  done
}

token_for() {
  case "$1" in
    "$WEB_SA_EMAIL") printf '%s' "$WEB_TOKEN" ;;
    "$GIT_TOKEN_SERVICE_SA_EMAIL") printf '%s' "$GIT_TOKEN_SERVICE_TOKEN" ;;
    "$CLOUD_AGENT_NEXT_SA_EMAIL") printf '%s' "$CLOUD_AGENT_NEXT_TOKEN" ;;
    "$KILOCLAW_SA_EMAIL") printf '%s' "$KILOCLAW_TOKEN" ;;
  esac
}

# Cloud KMS REST :testIamPermissions as the principal itself. This sees
# project-level inherited roles that a key policy cannot show.
# Exit codes: 0 granted, 10 denied, 11 token, 12 transport/API, 13/14 JSON.
kms_permission_probe() {
  local key="$1" permission="$3" max_time="$4"
  local +x token=""
  local +x curl_config=""
  local url payload response
  token="$2"
  { set +x; } 2>/dev/null
  if ! payload="$(python3 -c '
import json
import sys
print(json.dumps({"permissions": [sys.argv[1]]}))
' "$permission" 2>/dev/null)"; then
    return 13
  fi
  url="https://cloudkms.googleapis.com/v1/projects/${PROJECT}/locations/${LOCATION}/keyRings/${KEYRING}/cryptoKeys/${key}:testIamPermissions"
  # Keep the bearer token out of argv and out of xtrace: headers come from
  # curl's config stdin. --disable must come first so ~/.curlrc (trace, TLS
  # overrides) is never loaded.
  curl_config="header = \"Authorization: Bearer $token\"
header = \"Content-Type: application/json\"
header = \"Accept: application/json\""
  if ! response="$(printf '%s\n' "$curl_config" | curl --disable -fsS --config - \
    --max-time "$max_time" -X POST "$url" --data "$payload" 2>/dev/null)"; then
    return 12
  fi
  printf '%s' "$response" | python3 -c '
import json
import sys

try:
    body = json.load(sys.stdin)
except Exception:
    sys.exit(13)
if not isinstance(body, dict):
    sys.exit(14)
# ProtoJSON omits an empty repeated field, so a denied response is often just {}.
permitted = body.get("permissions", [])
if not isinstance(permitted, list) or not all(isinstance(item, str) for item in permitted):
    sys.exit(14)
sys.exit(0 if sys.argv[1] in permitted else 10)
' "$permission"
}

# One real deadline, no attempt cap. A newly granted allow is retried until the
# deadline; each retry probe, its --max-time, and its sleep are capped by the
# remaining time. Probe errors always fail with their own message.
assert_effective_permission() {
  local key="$1" member="$2" permission="$3" expectation="$4"
  local +x token=""
  token="$(token_for "$member")"
  [ -n "$token" ] || fail "no impersonated Cloud KMS token is available for serviceAccount:$member"
  local deadline=$((SECONDS + IAM_PROPAGATION_TIMEOUT_SECONDS))
  local delay=1 attempts=0
  while :; do
    local remaining=$((deadline - SECONDS))
    if [ "$attempts" -gt 0 ] && [ "$remaining" -le 0 ]; then
      fail_convergence "$member is not yet allowed $permission on $key; IAM has not converged within ${IAM_PROPAGATION_TIMEOUT_SECONDS}s"
    fi
    local max_time=$remaining
    if [ "$max_time" -gt 20 ]; then max_time=20; fi
    if [ "$max_time" -lt 1 ]; then max_time=1; fi
    attempts=$((attempts + 1))

    local code=0
    kms_permission_probe "$key" "$token" "$permission" "$max_time" || code=$?
    case "$code" in
      0)
        [ "$expectation" = "allowed" ] ||
          fail "$member is allowed forbidden $permission on $key"
        printf '  allowed: %s %s %s\n' "$permission" "$key" "$member"
        return 0
        ;;
      10)
        if [ "$expectation" = "denied" ]; then
          printf '  denied:  %s %s %s\n' "$permission" "$key" "$member"
          return 0
        fi
        remaining=$((deadline - SECONDS))
        if [ "$remaining" -le 0 ]; then
          fail_convergence "$member is not yet allowed $permission on $key; IAM has not converged within ${IAM_PROPAGATION_TIMEOUT_SECONDS}s"
        fi
        local sleep_for=$delay
        if [ "$sleep_for" -gt "$remaining" ]; then sleep_for=$remaining; fi
        printf '  waiting: %s %s %s (%ss remaining)\n' "$permission" "$key" "$member" "$remaining"
        sleep "$sleep_for"
        if [ "$delay" -lt 8 ]; then delay=$((delay * 2)); fi
        ;;
      *)
        fail "effective IAM probe for $member on $key failed (exit $code); check gcloud auth print-access-token impersonation and Cloud KMS API access"
        ;;
    esac
  done
}

check_direct_bindings() {
  local key policy code
  for key in "${KEYS[@]}"; do
    code=0
    policy="$(read_key_policy "$key")" || code=$?
    [ "$code" -eq 0 ] || fail "cannot read the IAM policy for $key (exit $code)"

    require_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$WEB_SA_EMAIL"
    if [ "$key" = "slack-oauth" ] && [ "$WEB_SLACK_OAUTH_DECRYPT_EXCEPTION" = "1" ]; then
      require_binding "$policy" "$key" roles/cloudkms.cryptoKeyDecrypter "$WEB_SA_EMAIL"
    else
      forbid_binding "$policy" "$key" roles/cloudkms.cryptoKeyDecrypter "$WEB_SA_EMAIL"
    fi

    case "$key" in
      scm-oauth)
        require_binding "$policy" "$key" roles/cloudkms.cryptoKeyDecrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
        if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
          require_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
        else
          forbid_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
        fi
        ;;
      byoc-credentials)
        require_binding "$policy" "$key" roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
        if [ "$BYOC_BACKFILL_WRITES" = "1" ]; then
          require_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
        else
          forbid_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
        fi
        ;;
      cloud-agent-env)
        require_binding "$policy" "$key" roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
        if [ "$CLOUD_AGENT_NEXT_V1_WRITES" = "1" ]; then
          require_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
        else
          forbid_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
        fi
        ;;
      kiloclaw-env)
        require_binding "$policy" "$key" roles/cloudkms.cryptoKeyDecrypter "$KILOCLAW_SA_EMAIL"
        if [ "$KILOCLAW_REWRAP_WRITES" = "1" ]; then
          require_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$KILOCLAW_SA_EMAIL"
        else
          forbid_binding "$policy" "$key" roles/cloudkms.cryptoKeyEncrypter "$KILOCLAW_SA_EMAIL"
        fi
        ;;
    esac
  done
}

check_effective_matrix() {
  local key
  mint_kms_tokens
  for key in "${KEYS[@]}"; do
    assert_effective_permission "$key" "$WEB_SA_EMAIL" "$ENCRYPT_PERMISSION" allowed
    if [ "$key" = "slack-oauth" ] && [ "$WEB_SLACK_OAUTH_DECRYPT_EXCEPTION" = "1" ]; then
      assert_effective_permission "$key" "$WEB_SA_EMAIL" "$DECRYPT_PERMISSION" allowed
    else
      assert_effective_permission "$key" "$WEB_SA_EMAIL" "$DECRYPT_PERMISSION" denied
    fi
  done
  for key in scm-oauth slack-oauth kiloclaw-env; do
    assert_effective_permission "$key" "$CLOUD_AGENT_NEXT_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
    assert_effective_permission "$key" "$CLOUD_AGENT_NEXT_SA_EMAIL" "$DECRYPT_PERMISSION" denied
  done
  for key in byoc-credentials cloud-agent-env; do
    assert_effective_permission "$key" "$CLOUD_AGENT_NEXT_SA_EMAIL" "$DECRYPT_PERMISSION" allowed
  done
  if [ "$BYOC_BACKFILL_WRITES" = "1" ]; then
    assert_effective_permission byoc-credentials "$CLOUD_AGENT_NEXT_SA_EMAIL" "$ENCRYPT_PERMISSION" allowed
  else
    assert_effective_permission byoc-credentials "$CLOUD_AGENT_NEXT_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
  fi
  if [ "$CLOUD_AGENT_NEXT_V1_WRITES" = "1" ]; then
    assert_effective_permission cloud-agent-env "$CLOUD_AGENT_NEXT_SA_EMAIL" "$ENCRYPT_PERMISSION" allowed
  else
    assert_effective_permission cloud-agent-env "$CLOUD_AGENT_NEXT_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
  fi
  for key in slack-oauth byoc-credentials cloud-agent-env kiloclaw-env; do
    assert_effective_permission "$key" "$GIT_TOKEN_SERVICE_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
    assert_effective_permission "$key" "$GIT_TOKEN_SERVICE_SA_EMAIL" "$DECRYPT_PERMISSION" denied
  done
  assert_effective_permission scm-oauth "$GIT_TOKEN_SERVICE_SA_EMAIL" "$DECRYPT_PERMISSION" allowed
  if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
    assert_effective_permission scm-oauth "$GIT_TOKEN_SERVICE_SA_EMAIL" "$ENCRYPT_PERMISSION" allowed
  else
    assert_effective_permission scm-oauth "$GIT_TOKEN_SERVICE_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
  fi
  for key in scm-oauth slack-oauth byoc-credentials cloud-agent-env; do
    assert_effective_permission "$key" "$KILOCLAW_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
    assert_effective_permission "$key" "$KILOCLAW_SA_EMAIL" "$DECRYPT_PERMISSION" denied
  done
  assert_effective_permission kiloclaw-env "$KILOCLAW_SA_EMAIL" "$DECRYPT_PERMISSION" allowed
  if [ "$KILOCLAW_REWRAP_WRITES" = "1" ]; then
    assert_effective_permission kiloclaw-env "$KILOCLAW_SA_EMAIL" "$ENCRYPT_PERMISSION" allowed
  else
    assert_effective_permission kiloclaw-env "$KILOCLAW_SA_EMAIL" "$ENCRYPT_PERMISSION" denied
  fi
}

print_effective_iam_guidance() {
  cat <<EOF
WARNING: effective IAM was not checked. A key policy cannot see project-level
inherited roles. Verify the full 4x5x2 matrix by impersonation before rollout:
  WEB (all keys): $ENCRYPT_PERMISSION allowed
  WEB (slack-oauth): $DECRYPT_PERMISSION $([ "$WEB_SLACK_OAUTH_DECRYPT_EXCEPTION" = "1" ] && echo allowed || echo denied)
  WEB (other keys): $DECRYPT_PERMISSION denied
  GIT TOKEN SERVICE (scm-oauth): $DECRYPT_PERMISSION allowed,
    $ENCRYPT_PERMISSION $([ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ] && echo allowed || echo denied)
  GIT TOKEN SERVICE (other keys): both denied
  CLOUD AGENT NEXT (byoc-credentials): $DECRYPT_PERMISSION allowed,
    $ENCRYPT_PERMISSION $([ "$BYOC_BACKFILL_WRITES" = "1" ] && echo allowed || echo denied)
  CLOUD AGENT NEXT (cloud-agent-env): $DECRYPT_PERMISSION allowed,
    $ENCRYPT_PERMISSION $([ "$CLOUD_AGENT_NEXT_V1_WRITES" = "1" ] && echo allowed || echo denied)
  CLOUD AGENT NEXT (SCM keys, kiloclaw-env): both denied
  KILOCLAW (kiloclaw-env): $DECRYPT_PERMISSION allowed,
    $ENCRYPT_PERMISSION $([ "$KILOCLAW_REWRAP_WRITES" = "1" ] && echo allowed || echo denied)
  KILOCLAW (other keys): both denied
Run MODE=verify-only with VERIFY_EFFECTIVE_IAM=1 once the operator can impersonate.
EOF
}

if [ "$MODE" = "provision" ]; then
  ensure_keyring
  for key in "${KEYS[@]}"; do
    ensure_key "$key"
  done
else
  for key in "${KEYS[@]}"; do
    key_exists "$key" || fail "$key is missing in MODE=verify-only"
  done
fi

for key in "${KEYS[@]}"; do
  assert_key_config "$key"
done

if [ "$MODE" = "provision" ]; then
  # The web deployment may write new credentials under every key but cannot read
  # existing SCM, BYOC, agent-environment, or KiloClaw rows. The one reviewed
  # exception is the slack-oauth decrypter: the Slack Web API client still runs in
  # Web. The matrix below fails if Web can decrypt anything else.
  for key in "${KEYS[@]}"; do
    bind_key "$key" roles/cloudkms.cryptoKeyEncrypter "$WEB_SA_EMAIL"
  done
  if [ "$WEB_SLACK_OAUTH_DECRYPT_EXCEPTION" = "1" ]; then
    bind_key slack-oauth roles/cloudkms.cryptoKeyDecrypter "$WEB_SA_EMAIL"
  fi
  bind_key scm-oauth roles/cloudkms.cryptoKeyDecrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
  bind_key byoc-credentials roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
  if [ "$BYOC_BACKFILL_WRITES" = "1" ]; then
    bind_key byoc-credentials roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
  fi
  bind_key cloud-agent-env roles/cloudkms.cryptoKeyDecrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
  # cloud-agent-next's /v1 profile and environment writers seal under cloud-agent-env.
  if [ "$CLOUD_AGENT_NEXT_V1_WRITES" = "1" ]; then
    bind_key cloud-agent-env roles/cloudkms.cryptoKeyEncrypter "$CLOUD_AGENT_NEXT_SA_EMAIL"
  fi
  bind_key kiloclaw-env roles/cloudkms.cryptoKeyDecrypter "$KILOCLAW_SA_EMAIL"
  # The KiloClaw DO re-wraps legacy RSA envelopes under kiloclaw-env in place.
  if [ "$KILOCLAW_REWRAP_WRITES" = "1" ]; then
    bind_key kiloclaw-env roles/cloudkms.cryptoKeyEncrypter "$KILOCLAW_SA_EMAIL"
  fi
  # git-token-service refreshes rotated SCM tokens in place.
  if [ "$GIT_TOKEN_SERVICE_REFRESH_WRITES" = "1" ]; then
    bind_key scm-oauth roles/cloudkms.cryptoKeyEncrypter "$GIT_TOKEN_SERVICE_SA_EMAIL"
  fi
fi

check_direct_bindings

if [ "$VERIFY_EFFECTIVE_IAM" = "1" ]; then
  check_effective_matrix
else
  print_effective_iam_guidance
fi

echo "Cloud KMS envelope keys in $LOCATION/$KEYRING:"
for key in "${KEYS[@]}"; do
  echo "  $key"
done
