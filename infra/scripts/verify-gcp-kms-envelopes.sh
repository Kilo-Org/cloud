#!/usr/bin/env bash
# OpenTofu owns the keys and grants. This check also tests inherited access.
# See docs/security/gcp-cloud-kms-migration.md for inputs and required access.
set -euo pipefail
# Do not trace impersonated tokens or export them to child processes.
{ set +x; } 2>/dev/null
set +a
unset token

fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

PROJECT="${KILO_GCP_PROJECT:?set KILO_GCP_PROJECT to the project that owns the keyring}"
LOCATION="${KILO_KMS_LOCATION:-europe-west3}"
KEYRING="${KILO_KMS_KEYRING:-kilo-envelopes}"
KEYS=(scm-oauth slack-oauth byoc-credentials cloud-agent-env kiloclaw-env)
SCOPE=(--project="$PROJECT" --location="$LOCATION" --keyring="$KEYRING")
KILOCLAW_SA_EMAIL="${KILOCLAW_SA_EMAIL:-kilo-kms-kiloclaw@${PROJECT}.iam.gserviceaccount.com}"
ACCOUNTS=("${WEB_SA_EMAIL:?}" "${GIT_TOKEN_SERVICE_SA_EMAIL:?}" "${CLOUD_AGENT_NEXT_SA_EMAIL:?}" "$KILOCLAW_SA_EMAIL")
VERIFY_EFFECTIVE_IAM="${VERIFY_EFFECTIVE_IAM:-1}"
[[ "$VERIFY_EFFECTIVE_IAM" =~ ^[01]$ ]] || fail 'VERIFY_EFFECTIVE_IAM must be 0 or 1'

python3 -c '
import re, sys
accounts = sys.argv[1:]
if not all(re.fullmatch(r"[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com", a) for a in accounts):
    sys.exit("Expected service account emails ending in .iam.gserviceaccount.com")
if len(set(a.lower() for a in accounts)) != len(accounts):
    sys.exit("Service accounts must be distinct")
' "${ACCOUNTS[@]}"

# One expectation for both the direct grants and the effective permission probes.
expected_access() {
  case "$1:$2" in
    "$WEB_SA_EMAIL:slack-oauth" | "$GIT_TOKEN_SERVICE_SA_EMAIL:scm-oauth" | "$CLOUD_AGENT_NEXT_SA_EMAIL:cloud-agent-env") echo both ;;
    "$WEB_SA_EMAIL:"*) echo encrypt ;;
    "$CLOUD_AGENT_NEXT_SA_EMAIL:byoc-credentials" | "$KILOCLAW_SA_EMAIL:kiloclaw-env") echo decrypt ;;
    *) echo none ;;
  esac
}

check_key() {
  local key="$1" config account
  local expected=()
  config="$(gcloud kms keys describe "$key" "${SCOPE[@]}" \
    --format='value(purpose,versionTemplate.protectionLevel,versionTemplate.algorithm,rotationPeriod,primary.state)')" ||
    fail "cannot describe $key"
  [ "$config" = $'ENCRYPT_DECRYPT\tSOFTWARE\tGOOGLE_SYMMETRIC_ENCRYPTION\t7776000s\tENABLED' ] ||
    fail "$key requires symmetric software encryption, 90-day rotation and an enabled primary version"

  for account in "${ACCOUNTS[@]}"; do
    expected+=("serviceAccount:$account" "$(expected_access "$account" "$key")")
  done
  gcloud kms keys get-iam-policy "$key" "${SCOPE[@]}" --format=json | python3 -c '
import json, sys
key = sys.argv[1]
accounts = dict(zip(sys.argv[2::2], sys.argv[3::2]))
roles = {"roles/cloudkms.cryptoKeyEncrypter": {"encrypt", "both"},
         "roles/cloudkms.cryptoKeyDecrypter": {"decrypt", "both"},
         "roles/cloudkms.cryptoKeyEncrypterDecrypter": set()}
expected = {(role, member) for role, access in roles.items()
            for member, required in accounts.items() if required in access}
bindings = json.load(sys.stdin)["bindings"]
if not isinstance(bindings, list):
    sys.exit(f"Invalid policy for {key}")
actual = set()
for binding in bindings:
    role, members = binding["role"], binding["members"]
    if not isinstance(role, str) or not isinstance(members, list) or not all(isinstance(m, str) for m in members):
        sys.exit(f"Invalid binding for {key}")
    for member in members:
        if role in roles and member in accounts:
            if "condition" in binding:
                sys.exit(f"Unexpected conditional grant on {key}: {role} for {member}")
            actual.add((role, member))
for role, member in expected - actual:
    sys.exit(f"{key} is missing {role} for {member}")
for role, member in actual - expected:
    sys.exit(f"{key} grants forbidden {role} to {member}")
' "$key" "${expected[@]}" || fail "cannot verify the IAM policy for $key"
}

check_effective_access() {
  local account="$1" token key url
  token="$(gcloud auth print-access-token --impersonate-service-account="$account" 2>/dev/null)" ||
    fail "cannot impersonate $account"
  [[ -n "$token" && "$token" != *[[:space:]\"\\]* ]] || fail "invalid token for $account"
  for key in "${KEYS[@]}"; do
    url="https://cloudkms.googleapis.com/v1/projects/$PROJECT/locations/$LOCATION/keyRings/$KEYRING/cryptoKeys/$key:testIamPermissions"
    # Keep the header out of argv and ignore ~/.curlrc, including trace settings.
    printf 'header = "Authorization: Bearer %s"\n' "$token" |
      curl --disable -fsS --config - --max-time 20 -H 'Content-Type: application/json' \
        --data '{"permissions":["cloudkms.cryptoKeyVersions.useToEncrypt","cloudkms.cryptoKeyVersions.useToDecrypt"]}' "$url" |
      python3 -c '
import json, sys
account, key, access = sys.argv[1:]
encrypt = "cloudkms.cryptoKeyVersions.useToEncrypt"
decrypt = "cloudkms.cryptoKeyVersions.useToDecrypt"
expected = {"both": {encrypt, decrypt}, "encrypt": {encrypt}, "decrypt": {decrypt}, "none": set()}[access]
# An empty repeated field is omitted when both permissions are denied.
body = json.load(sys.stdin)
if not isinstance(body, dict) or set(body) - {"permissions"}:
    sys.exit("Invalid permission response")
actual = body.get("permissions", [])
if not isinstance(actual, list) or set(actual) != expected:
    sys.exit(f"Unexpected effective access for {account} on {key}: expected {access}")
' "$account" "$key" "$(expected_access "$account" "$key")" || fail "permission check failed for $account on $key"
  done
}

for key in "${KEYS[@]}"; do check_key "$key"; done
echo 'Envelope key configuration and direct grants verified.'
if [ "$VERIFY_EFFECTIVE_IAM" = 1 ]; then
  for account in "${ACCOUNTS[@]}"; do check_effective_access "$account"; done
  echo 'Effective encrypt and decrypt permissions verified for all four accounts on all five keys.'
else
  echo 'WARNING: effective IAM was not checked. Inherited access is unverified.' >&2
fi
