#!/usr/bin/env bash
set -euo pipefail

# Provision the GCP Cloud KMS CryptoKeys that wrap Kilo's Postgres envelope DEKs.
#
# Idempotent: an existing keyring, CryptoKey, or IAM binding is left unchanged,
# so a re-run converges without rotating or rewriting anything.
#
# Usage:
#   KILO_GCP_PROJECT=<project> \
#   WEB_SA_EMAIL=<web service account> \
#   GIT_TOKEN_SERVICE_SA_EMAIL=<git-token-service service account> \
#   CLOUD_AGENT_NEXT_SA_EMAIL=<cloud-agent-next service account> \
#   scripts/security/setup-gcp-kms-envelopes.sh
#
#   DRY_RUN=1 ... scripts/security/setup-gcp-kms-envelopes.sh   # print only
#
# The keys serve only Kilo-owned envelope encryption. Customer BYOK stays in AWS
# KMS and must never be added to this keyring (`Q24`).

PROJECT="${KILO_GCP_PROJECT:?set KILO_GCP_PROJECT to the project that owns the keyring}"
LOCATION="${KILO_KMS_LOCATION:-europe-west3}"
KEYRING="${KILO_KMS_KEYRING:-kilo-envelopes}"
ROTATION_PERIOD="90d"

WEB_SA_EMAIL="${WEB_SA_EMAIL:-}"
GIT_TOKEN_SERVICE_SA_EMAIL="${GIT_TOKEN_SERVICE_SA_EMAIL:-}"
CLOUD_AGENT_NEXT_SA_EMAIL="${CLOUD_AGENT_NEXT_SA_EMAIL:-}"

KEYS=(scm-oauth slack-oauth byoc-credentials cloud-agent-env)

run() {
  if [ "${DRY_RUN:-0}" = "1" ]; then
    printf 'dry-run:'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

next_rotation_time() {
  local value
  if value="$(date -u -v+90d '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null)"; then
    printf '%s' "$value"
  else
    date -u -d '+90 days' '+%Y-%m-%dT%H:%M:%SZ'
  fi
}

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
  run gcloud kms keyrings create "$KEYRING" \
    --project="$PROJECT" --location="$LOCATION" --quiet
}

ensure_key() {
  local key="$1"
  if key_exists "$key"; then
    echo "key exists: $key"
    return 0
  fi
  run gcloud kms keys create "$key" \
    --project="$PROJECT" \
    --location="$LOCATION" \
    --keyring="$KEYRING" \
    --purpose=encryption \
    --rotation-period="$ROTATION_PERIOD" \
    --next-rotation-time="$NEXT_ROTATION_TIME" \
    --quiet
}

bind_key() {
  local key="$1"
  local role="$2"
  local member="$3"
  if [ -z "$member" ]; then
    return 0
  fi
  run gcloud kms keys add-iam-policy-binding "$key" \
    --project="$PROJECT" \
    --location="$LOCATION" \
    --keyring="$KEYRING" \
    --member="serviceAccount:$member" \
    --role="$role" \
    --quiet
}

NEXT_ROTATION_TIME="$(next_rotation_time)"

ensure_keyring
for key in "${KEYS[@]}"; do
  ensure_key "$key"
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

echo "Cloud KMS envelope keys in $LOCATION/$KEYRING:"
for key in "${KEYS[@]}"; do
  echo "  $key"
done
