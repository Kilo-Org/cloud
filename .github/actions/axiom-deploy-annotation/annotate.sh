#!/usr/bin/env bash
# Best-effort Axiom deploy annotation, mirroring the Vercel promote step in
# promote-vercel-deployment.yml: a missing token (fork, dry run, an STS bundle
# without the key yet) or a failed request warns and exits 0, so an annotation
# can never fail a deploy that already succeeded.
set -uo pipefail

unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL

token=${INPUT_TOKEN:-}
datasets_csv=${INPUT_DATASETS:-}
service=${INPUT_SERVICE:-}
sha=${INPUT_SHA:-}
version=${INPUT_VERSION:-}
url=${INPUT_URL:-}
org_id=${AXIOM_ORG_ID:-kilo-code-nvjh}

if [ -z "$token" ]; then
  echo "::warning::Skipping deployment annotation because AXIOM_ANNOTATION_TOKEN is unavailable"
  exit 0
fi
# Both values land inside quoted curl --config lines below: a quote, backslash,
# whitespace or control character would rewrite that config, so refuse them.
if [[ "$token" =~ [[:cntrl:][:space:]\"\\] || "$org_id" =~ [[:cntrl:][:space:]\"\\] ]]; then
  echo "::warning::Skipping deployment annotation because the Axiom token or org id is invalid"
  exit 0
fi
if [[ ! "$service" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo "::warning::Skipping deployment annotation because the service name is invalid"
  exit 0
fi
if [[ ! "$sha" =~ ^[0-9a-f]{7,64}$ ]]; then
  echo "::warning::Skipping deployment annotation because the SHA is invalid"
  exit 0
fi

# Datasets arrive comma-separated; trim only the whitespace around each comma
# so an internal space stays visible to validation instead of being collapsed.
datasets_json='[]'
IFS=',' read -r -a dataset_names <<<"$datasets_csv"
for dataset in "${dataset_names[@]}"; do
  dataset=${dataset#"${dataset%%[![:space:]]*}"}
  dataset=${dataset%"${dataset##*[![:space:]]}"}
  if [[ ! "$dataset" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]]; then
    echo "::warning::Skipping deployment annotation because a dataset name is invalid"
    exit 0
  fi
  datasets_json=$(jq -cn --argjson list "$datasets_json" --arg dataset "$dataset" '$list + [$dataset]')
done
if [ "$datasets_json" = '[]' ]; then
  echo "::warning::Skipping deployment annotation because no dataset was given"
  exit 0
fi

short_sha=${sha:0:8}
description="service=$service sha=$sha"
if [ -n "$version" ]; then
  description="$description version=$version"
fi
deploy_time=$(date -u +%Y-%m-%dT%H:%M:%SZ)

payload=$(jq -cn \
  --argjson datasets "$datasets_json" \
  --arg time "$deploy_time" \
  --arg title "$service · $short_sha" \
  --arg description "$description" \
  --arg url "$url" \
  --arg type "$service-production-deployment" \
  '{datasets:$datasets, type:$type, time:$time, title:$title, description:$description} + (if $url == "" then {} else {url:$url} end)')

# The token reaches curl through its stdin config, never through argv, and
# `-q` comes first so a runner `.curlrc` cannot rewrite or trace the request.
curl_exit=0
for attempt in 1 2 3; do
  if response=$(printf 'header = "Authorization: Bearer %s"\nheader = "X-Axiom-Org-Id: %s"\nheader = "Content-Type: application/json"\n' "$token" "$org_id" |
    curl -q --fail-with-body --silent --show-error \
      --config - \
      --connect-timeout 10 \
      --max-time 30 \
      --proto '=https' \
      --request POST \
      --data "$payload" \
      https://api.axiom.co/v2/annotations 2>&1); then
    echo "Created Axiom annotation for $service deployment $short_sha"
    exit 0
  else
    curl_exit=$?
  fi

  error=${response//$'\n'/ }
  echo "Axiom annotation attempt $attempt/3 failed (curl exit $curl_exit): ${error:0:500}"
  if [ "$attempt" != "3" ]; then
    sleep 2
  fi
done

echo "::warning::Failed to create Axiom annotation for $service after 3 attempts (last curl exit $curl_exit)"
exit 0
