#!/usr/bin/env bash
# Bake an immutable arm64 AL2023 AMI for @kilocode/github-egress using an isolated zero-SSH
# cloud-init builder and private S3 staging. Prints the resulting AMI ID (reused or newly baked)
# to stdout; all diagnostic logs go to stderr.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_PATH="${SCRIPT_DIR}/bake-ami.sh"
TEMPLATE_PATH="${TEMPLATE_PATH:-}"
STACK_NAME="${STACK_NAME:-github-egress}"
EGRESS_LOG_GROUP_NAME="${EGRESS_LOG_GROUP_NAME:-}"

AWS_REGION="${AWS_REGION:-us-east-1}"
BUNDLE_PATH="${BUNDLE_PATH:-services/github-egress/dist/server.mjs}"
EXPECTED_BUNDLE_SHA256="${EXPECTED_BUNDLE_SHA256:?EXPECTED_BUNDLE_SHA256 is required}"
BAKE_BUCKET="${BAKE_BUCKET:?BAKE_BUCKET is required}"
BAKE_SUBNET_ID="${BAKE_SUBNET_ID:?BAKE_SUBNET_ID is required}"
BAKE_SG_ID="${BAKE_SG_ID:?BAKE_SG_ID is required}"
BUILDER_INSTANCE_PROFILE_ARN="${BUILDER_INSTANCE_PROFILE_ARN:?BUILDER_INSTANCE_PROFILE_ARN is required}"
GIT_SHA="${GIT_SHA:-$(git rev-parse --short=12 HEAD)}"
FORCE_REBAKE="${FORCE_REBAKE:-false}"
BAKE_TIMEOUT_SECONDS="${BAKE_TIMEOUT_SECONDS:-600}"
CONSOLE_POLL_SECONDS="${CONSOLE_POLL_SECONDS:-30}"
POLL_INTERVAL_SECONDS="${POLL_INTERVAL_SECONDS:-5}"
POWEROFF_FLUSH_SECONDS="${POWEROFF_FLUSH_SECONDS:-25}"
STALE_BUILDER_MINUTES="${STALE_BUILDER_MINUTES:-30}"

log() {
  echo "[bake-ami] $*" >&2
}

die() {
  echo "[bake-ami] ERROR: $*" >&2
  exit 1
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

sha256_string() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$1" | sha256sum | awk '{print $1}'
  else
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
  fi
}

if [[ "$AWS_REGION" != "us-east-1" ]]; then
  die "AWS_REGION must be us-east-1 (got ${AWS_REGION})"
fi

if [[ ! -f "$BUNDLE_PATH" ]]; then
  die "bundle not found at ${BUNDLE_PATH}"
fi

# Node runtime metadata is owned by the repository (.nvmrc and the shared pnpm-store checksum
# manifest). Local and copied-script invocations read them from the repository root or the current
# directory; CI runs from a sparse .ci-helpers checkout whose git objects still hold the files.
REPO_ROOT="${SCRIPT_DIR}/../../../.."
NODE_METADATA_GIT_DIR=""
if [[ -d "${REPO_ROOT}/.git" || -f "${REPO_ROOT}/.git" ]]; then
  NODE_METADATA_GIT_DIR="$REPO_ROOT"
elif [[ -d ".git" || -f ".git" ]]; then
  NODE_METADATA_GIT_DIR="."
fi

if [[ -z "${NVMRC_PATH:-}" ]]; then
  if [[ -f "${REPO_ROOT}/.nvmrc" ]]; then
    NVMRC_PATH="${REPO_ROOT}/.nvmrc"
  elif [[ -f ".nvmrc" ]]; then
    NVMRC_PATH=".nvmrc"
  fi
fi
if [[ -n "${NVMRC_PATH:-}" ]]; then
  if [[ ! -f "$NVMRC_PATH" ]]; then
    die "Node version file not found at ${NVMRC_PATH}"
  fi
  NODE_VERSION="$(tr -d '[:space:]' < "$NVMRC_PATH")"
  NODE_VERSION_SOURCE="$NVMRC_PATH"
elif [[ -n "$NODE_METADATA_GIT_DIR" ]] && git -C "$NODE_METADATA_GIT_DIR" show "HEAD:.nvmrc" >/dev/null 2>&1; then
  NODE_VERSION="$(git -C "$NODE_METADATA_GIT_DIR" show "HEAD:.nvmrc" | tr -d '[:space:]')"
  NODE_VERSION_SOURCE="git HEAD:.nvmrc"
else
  die "Node version file not found at ${REPO_ROOT}/.nvmrc"
fi

if [[ -z "${NODE_CHECKSUMS_PATH:-}" ]]; then
  if [[ -f "${REPO_ROOT}/.github/actions/pnpm-store/node-cache/checksums.json" ]]; then
    NODE_CHECKSUMS_PATH="${REPO_ROOT}/.github/actions/pnpm-store/node-cache/checksums.json"
  elif [[ -f ".github/actions/pnpm-store/node-cache/checksums.json" ]]; then
    NODE_CHECKSUMS_PATH=".github/actions/pnpm-store/node-cache/checksums.json"
  fi
fi
if [[ -n "${NODE_CHECKSUMS_PATH:-}" ]]; then
  if [[ ! -f "$NODE_CHECKSUMS_PATH" ]]; then
    die "Node checksum manifest not found at ${NODE_CHECKSUMS_PATH}"
  fi
  NODE_CHECKSUMS_SOURCE="$NODE_CHECKSUMS_PATH"
  NODE_CHECKSUMS_JSON="$(cat "$NODE_CHECKSUMS_PATH")"
elif [[ -n "$NODE_METADATA_GIT_DIR" ]] && git -C "$NODE_METADATA_GIT_DIR" show "HEAD:.github/actions/pnpm-store/node-cache/checksums.json" >/dev/null 2>&1; then
  NODE_CHECKSUMS_SOURCE="git HEAD:.github/actions/pnpm-store/node-cache/checksums.json"
  NODE_CHECKSUMS_JSON="$(git -C "$NODE_METADATA_GIT_DIR" show "HEAD:.github/actions/pnpm-store/node-cache/checksums.json")"
else
  die "Node checksum manifest not found at ${REPO_ROOT}/.github/actions/pnpm-store/node-cache/checksums.json"
fi

if [[ ! "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  die "invalid Node version in ${NODE_VERSION_SOURCE}: ${NODE_VERSION}"
fi
NODE_TARBALL_KEY="node-v${NODE_VERSION}-linux-arm64.tar.xz"
if ! NODE_TARBALL_SHA256="$(jq -er --arg key "$NODE_TARBALL_KEY" '.[$key] | select(type == "string")' <<<"$NODE_CHECKSUMS_JSON")"; then
  die "missing Node arm64 checksum for ${NODE_TARBALL_KEY} in ${NODE_CHECKSUMS_SOURCE}"
fi
if [[ ! "$NODE_TARBALL_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  die "invalid Node arm64 checksum for ${NODE_TARBALL_KEY} in ${NODE_CHECKSUMS_SOURCE}: ${NODE_TARBALL_SHA256}"
fi

# CI bootstrap IAM policies are the single source of truth for the base AMI SSM parameter, S3
# staging prefix, and builder Purpose tag enforced on bake-ami.sh's AWS calls. Resolve and validate
# all three before any AWS request so policy drift fails closed without staging or launching.
BOOTSTRAP_TEMPLATE_PATH="${BOOTSTRAP_TEMPLATE_PATH:-}"
BOOTSTRAP_TEMPLATE_SOURCE=""
if [[ -n "$BOOTSTRAP_TEMPLATE_PATH" ]]; then
  if [[ ! -f "$BOOTSTRAP_TEMPLATE_PATH" ]]; then
    die "CI bootstrap template not found at ${BOOTSTRAP_TEMPLATE_PATH}"
  fi
  BOOTSTRAP_TEMPLATE_SOURCE="$BOOTSTRAP_TEMPLATE_PATH"
  BOOTSTRAP_TEMPLATE_JSON="$(cat "$BOOTSTRAP_TEMPLATE_PATH")"
elif [[ -f "${SCRIPT_DIR}/template.ci-bootstrap.json" ]]; then
  BOOTSTRAP_TEMPLATE_SOURCE="${SCRIPT_DIR}/template.ci-bootstrap.json"
  BOOTSTRAP_TEMPLATE_JSON="$(cat "$BOOTSTRAP_TEMPLATE_SOURCE")"
elif [[ -f "services/github-egress/deploy/aws/template.ci-bootstrap.json" ]]; then
  BOOTSTRAP_TEMPLATE_SOURCE="services/github-egress/deploy/aws/template.ci-bootstrap.json"
  BOOTSTRAP_TEMPLATE_JSON="$(cat "$BOOTSTRAP_TEMPLATE_SOURCE")"
elif [[ -n "$NODE_METADATA_GIT_DIR" ]] && git -C "$NODE_METADATA_GIT_DIR" show "HEAD:services/github-egress/deploy/aws/template.ci-bootstrap.json" >/dev/null 2>&1; then
  BOOTSTRAP_TEMPLATE_SOURCE="git HEAD:services/github-egress/deploy/aws/template.ci-bootstrap.json"
  BOOTSTRAP_TEMPLATE_JSON="$(git -C "$NODE_METADATA_GIT_DIR" show "HEAD:services/github-egress/deploy/aws/template.ci-bootstrap.json")"
else
  die "CI bootstrap template not found at ${SCRIPT_DIR}/template.ci-bootstrap.json"
fi

if ! jq -e 'type == "object"' >/dev/null 2>&1 <<<"$BOOTSTRAP_TEMPLATE_JSON"; then
  die "invalid CI bootstrap template JSON from ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi

if ! BASE_AMI_RESOURCE="$(
  jq -er '
    [
      .Resources.CiDeployRole.Properties.Policies[]?
      | .PolicyDocument.Statement[]?
      | select(.Sid == "ReadBaseAmiParameter")
      | .Resource? | select(type == "object") | .["Fn::Sub"]
      | select(type == "string")
    ]
    | if length == 1 then .[0] else empty end
  ' <<<"$BOOTSTRAP_TEMPLATE_JSON"
)"; then
  die "missing CiDeployRole ReadBaseAmiParameter policy in ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi
if [[ ! "$BASE_AMI_RESOURCE" =~ ^arn:\$\{AWS::Partition\}:ssm:us-east-1::parameter(/[A-Za-z0-9._/-]+)$ ]]; then
  die "invalid ReadBaseAmiParameter resource in ${BOOTSTRAP_TEMPLATE_SOURCE}: ${BASE_AMI_RESOURCE}"
fi
BASE_AMI_SSM_PARAM="${BASH_REMATCH[1]}"
if [[ ! "$BASE_AMI_SSM_PARAM" =~ ^/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]]; then
  die "invalid base AMI SSM parameter in ${BOOTSTRAP_TEMPLATE_SOURCE}: ${BASE_AMI_SSM_PARAM}"
fi

if ! BUILDER_STAGED_RESOURCE="$(
  jq -er '
    [
      .Resources.BuilderInstanceRole.Properties.Policies[]?
      | select(.PolicyName == "ReadStagedArtifact")
      | .PolicyDocument.Statement[]?
      | select(
          .Effect == "Allow"
          and ((.Action | if type == "array" then . else [.] end) | index("s3:GetObject") != null)
        )
      | .Resource? | select(type == "object") | .["Fn::Sub"]
      | select(type == "string")
    ]
    | if length == 1 then .[0] else empty end
  ' <<<"$BOOTSTRAP_TEMPLATE_JSON"
)"; then
  die "missing BuilderInstanceRole ReadStagedArtifact policy in ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi
if [[ ! "$BUILDER_STAGED_RESOURCE" =~ ^\$\{StagingBucket\.Arn\}/(.+)/\*$ ]]; then
  die "invalid BuilderInstanceRole ReadStagedArtifact resource in ${BOOTSTRAP_TEMPLATE_SOURCE}: ${BUILDER_STAGED_RESOURCE}"
fi
BUILDER_STAGED_PREFIX="${BASH_REMATCH[1]}"
if [[ ! "$BUILDER_STAGED_PREFIX" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]]; then
  die "invalid S3 staging prefix in BuilderInstanceRole ReadStagedArtifact: ${BUILDER_STAGED_PREFIX}"
fi

if ! STAGE_ARTIFACTS_RESOURCE="$(
  jq -er '
    [
      .Resources.CiDeployRole.Properties.Policies[]?
      | .PolicyDocument.Statement[]?
      | select(.Sid == "StageArtifacts")
      | .Resource? | select(type == "object") | .["Fn::Sub"]
      | select(type == "string")
    ]
    | if length == 1 then .[0] else empty end
  ' <<<"$BOOTSTRAP_TEMPLATE_JSON"
)"; then
  die "missing CiDeployRole StageArtifacts policy in ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi
if [[ ! "$STAGE_ARTIFACTS_RESOURCE" =~ ^\$\{StagingBucket\.Arn\}/(.+)/\*$ ]]; then
  die "invalid CiDeployRole StageArtifacts resource in ${BOOTSTRAP_TEMPLATE_SOURCE}: ${STAGE_ARTIFACTS_RESOURCE}"
fi
STAGE_ARTIFACTS_PREFIX="${BASH_REMATCH[1]}"
if [[ ! "$STAGE_ARTIFACTS_PREFIX" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]]; then
  die "invalid S3 staging prefix in CiDeployRole StageArtifacts: ${STAGE_ARTIFACTS_PREFIX}"
fi

if ! LIST_STAGED_PREFIX="$(
  jq -er '
    [
      .Resources.CiDeployRole.Properties.Policies[]?
      | .PolicyDocument.Statement[]?
      | select(.Sid == "ListStagedArtifacts")
      | .Condition? | select(type == "object")
      | .StringLike? | select(type == "object")
      | .["s3:prefix"]
      | select(type == "string")
    ]
    | if length == 1 then .[0] else empty end
  ' <<<"$BOOTSTRAP_TEMPLATE_JSON"
)"; then
  die "missing CiDeployRole ListStagedArtifacts s3:prefix condition in ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi
if [[ ! "$LIST_STAGED_PREFIX" =~ ^(.+)/\*$ ]]; then
  die "invalid CiDeployRole ListStagedArtifacts s3:prefix condition in ${BOOTSTRAP_TEMPLATE_SOURCE}: ${LIST_STAGED_PREFIX}"
fi
LIST_STAGED_PREFIX_VALUE="${BASH_REMATCH[1]}"
if [[ ! "$LIST_STAGED_PREFIX_VALUE" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]]; then
  die "invalid S3 staging prefix in CiDeployRole ListStagedArtifacts condition: ${LIST_STAGED_PREFIX_VALUE}"
fi

if [[ "$BUILDER_STAGED_PREFIX" != "$STAGE_ARTIFACTS_PREFIX" || "$BUILDER_STAGED_PREFIX" != "$LIST_STAGED_PREFIX_VALUE" ]]; then
  die "S3 staging prefix mismatch in ${BOOTSTRAP_TEMPLATE_SOURCE}: ReadStagedArtifact=${BUILDER_STAGED_PREFIX} StageArtifacts=${STAGE_ARTIFACTS_PREFIX} ListStagedArtifacts=${LIST_STAGED_PREFIX_VALUE}"
fi
S3_STAGING_PREFIX="$BUILDER_STAGED_PREFIX"

if ! LAUNCH_BUILDER_PURPOSE="$(
  jq -er '
    [
      .Resources.CiDeployRole.Properties.Policies[]?
      | .PolicyDocument.Statement[]?
      | select(.Sid == "LaunchBuilderInstanceAndVolume")
      | .Condition? | select(type == "object")
      | .StringEquals? | select(type == "object")
      | .["aws:RequestTag/Purpose"]
      | select(type == "string")
    ]
    | if length == 1 then .[0] else empty end
  ' <<<"$BOOTSTRAP_TEMPLATE_JSON"
)"; then
  die "missing CiDeployRole LaunchBuilderInstanceAndVolume aws:RequestTag/Purpose condition in ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi
if [[ ! "$LAUNCH_BUILDER_PURPOSE" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "invalid builder Purpose in CiDeployRole LaunchBuilderInstanceAndVolume: ${LAUNCH_BUILDER_PURPOSE}"
fi

if ! MANAGE_BUILDER_PURPOSE="$(
  jq -er '
    [
      .Resources.CiDeployRole.Properties.Policies[]?
      | .PolicyDocument.Statement[]?
      | select(.Sid == "ManageTaggedBuilders")
      | .Condition? | select(type == "object")
      | .StringEquals? | select(type == "object")
      | .["ec2:ResourceTag/Purpose"]
      | select(type == "string")
    ]
    | if length == 1 then .[0] else empty end
  ' <<<"$BOOTSTRAP_TEMPLATE_JSON"
)"; then
  die "missing CiDeployRole ManageTaggedBuilders ec2:ResourceTag/Purpose condition in ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi
if [[ ! "$MANAGE_BUILDER_PURPOSE" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "invalid builder Purpose in CiDeployRole ManageTaggedBuilders: ${MANAGE_BUILDER_PURPOSE}"
fi
if [[ "$LAUNCH_BUILDER_PURPOSE" != "$MANAGE_BUILDER_PURPOSE" ]]; then
  die "builder Purpose mismatch in ${BOOTSTRAP_TEMPLATE_SOURCE}: LaunchBuilderInstanceAndVolume=${LAUNCH_BUILDER_PURPOSE} ManageTaggedBuilders=${MANAGE_BUILDER_PURPOSE}"
fi
BUILDER_PURPOSE="$LAUNCH_BUILDER_PURPOSE"

if ! PRUNE_OLD_EGRESS_AMIS_PURPOSE="$(
  jq -er '
    [
      .Resources.CiDeployRole.Properties.Policies[]?
      | .PolicyDocument.Statement[]?
      | select(.Sid == "PruneOldEgressAmis")
      | .Condition? | select(type == "object")
      | .StringEquals? | select(type == "object")
      | .["ec2:ResourceTag/Purpose"]
      | select(type == "string")
    ]
    | if length == 1 then .[0] else empty end
  ' <<<"$BOOTSTRAP_TEMPLATE_JSON"
)"; then
  die "missing CiDeployRole PruneOldEgressAmis ec2:ResourceTag/Purpose condition in ${BOOTSTRAP_TEMPLATE_SOURCE}"
fi
if [[ ! "$PRUNE_OLD_EGRESS_AMIS_PURPOSE" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "invalid image Purpose in CiDeployRole PruneOldEgressAmis: ${PRUNE_OLD_EGRESS_AMIS_PURPOSE}"
fi

# CI runs the scripts from a sparse checkout that omits the candidate template, which is checked
# out at the workspace root. Fall back to the repository-relative candidate path when the sibling
# template is not present.
if [[ -z "$TEMPLATE_PATH" ]]; then
  if [[ -f "${SCRIPT_DIR}/template.egress.json" ]]; then
    TEMPLATE_PATH="${SCRIPT_DIR}/template.egress.json"
  elif [[ -f "services/github-egress/deploy/aws/template.egress.json" ]]; then
    TEMPLATE_PATH="services/github-egress/deploy/aws/template.egress.json"
  else
    TEMPLATE_PATH="${SCRIPT_DIR}/template.egress.json"
  fi
fi
if [[ ! -f "$TEMPLATE_PATH" ]]; then
  die "template not found at ${TEMPLATE_PATH}"
fi

# The published AMI Purpose tag lives in the template metadata and must match the CI bootstrap
# pruning condition so baking, reuse discovery and pruning cannot drift. Legacy templates without
# the metadata derive the value from the validated bootstrap condition.
IMAGE_PURPOSE="$(jq -r '.Metadata.KiloImagePurpose // ""' "$TEMPLATE_PATH")"
if [[ -z "$IMAGE_PURPOSE" ]]; then
  IMAGE_PURPOSE="$PRUNE_OLD_EGRESS_AMIS_PURPOSE"
elif [[ ! "$IMAGE_PURPOSE" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "invalid Metadata.KiloImagePurpose in ${TEMPLATE_PATH}: ${IMAGE_PURPOSE}"
elif [[ "$IMAGE_PURPOSE" != "$PRUNE_OLD_EGRESS_AMIS_PURPOSE" ]]; then
  die "AMI Purpose mismatch in ${TEMPLATE_PATH}: Metadata.KiloImagePurpose=${IMAGE_PURPOSE} PruneOldEgressAmis=${PRUNE_OLD_EGRESS_AMIS_PURPOSE}"
fi

ACTUAL_BUNDLE_SHA256="$(sha256_file "$BUNDLE_PATH")"
if [[ "$ACTUAL_BUNDLE_SHA256" != "$EXPECTED_BUNDLE_SHA256" ]]; then
  die "bundle SHA-256 mismatch: expected ${EXPECTED_BUNDLE_SHA256}, got ${ACTUAL_BUNDLE_SHA256}"
fi

# deploy.sh preserves existing stack parameter values, so an existing stack's effective
# EgressLogGroupName wins over the template default. On the first deploy (no stack yet) or when
# no override is set, fall back to the template default.
if [[ -z "$EGRESS_LOG_GROUP_NAME" ]]; then
  if STACK_JSON="$(aws cloudformation describe-stacks \
    --region "$AWS_REGION" \
    --stack-name "$STACK_NAME" \
    --query 'Stacks[0].{Parameters:Parameters,Outputs:Outputs}' \
    --output json 2>&1)"; then
    EGRESS_LOG_GROUP_NAME="$(
      printf '%s' "$STACK_JSON" | jq -r '
        ([.Parameters[]? | select(.ParameterKey == "EgressLogGroupName") | .ParameterValue][0] // "")
        as $parameter
        | if ($parameter | type) == "string" and ($parameter | length) > 0
          then $parameter
          else ([.Outputs[]? | select(.OutputKey == "LogGroupName") | .OutputValue][0] // "")
          end
      '
    )"
    if [[ "$EGRESS_LOG_GROUP_NAME" == "null" ]]; then
      EGRESS_LOG_GROUP_NAME=""
    fi
  elif [[ "$STACK_JSON" == *"does not exist"* ]]; then
    log "stack ${STACK_NAME} does not exist yet; using template default for EgressLogGroupName"
  else
    die "failed to read stack ${STACK_NAME} for EgressLogGroupName: ${STACK_JSON}"
  fi
fi
if [[ -z "$EGRESS_LOG_GROUP_NAME" ]]; then
  EGRESS_LOG_GROUP_NAME="$(
    jq -r '
      if (.Parameters.EgressLogGroupName.Default? | type) == "string"
        and (.Parameters.EgressLogGroupName.Default | length) > 0
      then .Parameters.EgressLogGroupName.Default
      elif (.Resources.EgressLogGroup.Properties.LogGroupName? | type) == "string"
        and (.Resources.EgressLogGroup.Properties.LogGroupName | length) > 0
      then .Resources.EgressLogGroup.Properties.LogGroupName
      else empty
      end
    ' "$TEMPLATE_PATH"
  )"
fi
if [[ -z "$EGRESS_LOG_GROUP_NAME" ]]; then
  die "failed to resolve EgressLogGroupName from stack ${STACK_NAME} or ${TEMPLATE_PATH}"
fi

BASE_AMI_ID="$(
  aws ssm get-parameter \
    --region "$AWS_REGION" \
    --name "$BASE_AMI_SSM_PARAM" \
    --query 'Parameter.Value' \
    --output text
)"
if [[ ! "$BASE_AMI_ID" =~ ^ami-[0-9a-f]+$ ]]; then
  die "unexpected base AMI ID from SSM: ${BASE_AMI_ID}"
fi

SCRIPT_SHA256="$(sha256_file "$SCRIPT_PATH")"
BUILD_KEY="$(sha256_string "${ACTUAL_BUNDLE_SHA256}|${NODE_VERSION}|${NODE_TARBALL_SHA256}|${BASE_AMI_ID}|${SCRIPT_SHA256}|${EGRESS_LOG_GROUP_NAME}")"
log "computed BuildKey=${BUILD_KEY} (base=${BASE_AMI_ID}, node=${NODE_VERSION}, logGroup=${EGRESS_LOG_GROUP_NAME}, git=${GIT_SHA})"

if [[ "$FORCE_REBAKE" != "true" ]]; then
  EXISTING_AMI="$(
    aws ec2 describe-images \
      --region "$AWS_REGION" \
      --owners self \
      --filters \
        "Name=state,Values=available" \
        "Name=tag:Purpose,Values=${IMAGE_PURPOSE}" \
        "Name=tag:BuildKey,Values=${BUILD_KEY}" \
      --query 'sort_by(Images, &CreationDate)[-1].ImageId' \
      --output text
  )"
  if [[ "$EXISTING_AMI" =~ ^ami-[0-9a-f]+$ ]]; then
    log "reusing existing AMI ${EXISTING_AMI} matching BuildKey=${BUILD_KEY}"
    printf '%s\n' "$EXISTING_AMI"
    exit 0
  fi
fi

# Sweep any stale builders left behind by an abruptly killed earlier runner.
CUTOFF_EPOCH=$(( $(date +%s) - STALE_BUILDER_MINUTES * 60 ))
STALE_JSON="$(
  aws ec2 describe-instances \
    --region "$AWS_REGION" \
    --filters \
      "Name=tag:Purpose,Values=${BUILDER_PURPOSE}" \
      "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].{Id:InstanceId,LaunchTime:LaunchTime}' \
    --output json
)"
STALE_IDS="$(
  printf '%s' "$STALE_JSON" | jq -r --argjson cutoff "$CUTOFF_EPOCH" '
    .[]
    | select((.LaunchTime | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601) < $cutoff)
    | .Id
  '
)"
if [[ -n "$STALE_IDS" ]]; then
  log "terminating stale builder instances: ${STALE_IDS//$'\n'/ }"
  # shellcheck disable=SC2086
  aws ec2 terminate-instances --region "$AWS_REGION" --instance-ids $STALE_IDS >/dev/null || true
fi

RUN_TOKEN="${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$"
S3_KEY="${S3_STAGING_PREFIX}/${BUILD_KEY}-${RUN_TOKEN}/server.mjs"
BUILDER_INSTANCE_ID=""
USER_DATA_FILE="$(mktemp)"
AWS_ERR_FILE="$(mktemp)"

cleanup() {
  local rc=$?
  if [[ -n "$BUILDER_INSTANCE_ID" ]]; then
    log "terminating builder instance ${BUILDER_INSTANCE_ID}"
    aws ec2 terminate-instances \
      --region "$AWS_REGION" \
      --instance-ids "$BUILDER_INSTANCE_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "${S3_UPLOADED:-}" ]]; then
    log "removing staged artifact s3://${BAKE_BUCKET}/${S3_KEY}"
    aws s3 rm "s3://${BAKE_BUCKET}/${S3_KEY}" --region "$AWS_REGION" >/dev/null 2>&1 || true
  fi
  rm -f "$USER_DATA_FILE" "$AWS_ERR_FILE"
  exit "$rc"
}
trap cleanup EXIT

log "uploading verified bundle to s3://${BAKE_BUCKET}/${S3_KEY}"
aws s3 cp "$BUNDLE_PATH" "s3://${BAKE_BUCKET}/${S3_KEY}" --region "$AWS_REGION" >/dev/null
S3_UPLOADED=1

cat >"$USER_DATA_FILE" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec >/dev/console 2>&1

# Only a clean completion powers off the builder. A failure emits KILO-BAKE-FAILED
# so the host poll loop fails fast without ever reaching Client.InstanceInitiatedShutdown.
trap 'echo "KILO-BAKE-FAILED:${BUILD_KEY}"' EXIT

dnf install -y amazon-cloudwatch-agent aws-cfn-bootstrap
test -x /opt/aws/bin/cfn-signal

curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-arm64.tar.xz" -o /tmp/node.tar.xz
echo "${NODE_TARBALL_SHA256}  /tmp/node.tar.xz" | sha256sum -c -
tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
rm -f /tmp/node.tar.xz
test "\$(/usr/local/bin/node --version)" = "v${NODE_VERSION}"

aws s3 cp "s3://${BAKE_BUCKET}/${S3_KEY}" /tmp/server.mjs --region "${AWS_REGION}"
echo "${ACTUAL_BUNDLE_SHA256}  /tmp/server.mjs" | sha256sum -c -

useradd --system --user-group --no-create-home --shell /usr/sbin/nologin kilo-egress
install -d -m 0755 /opt/github-egress
install -m 0755 /tmp/server.mjs /opt/github-egress/server.mjs
rm -f /tmp/server.mjs

cat >/etc/systemd/system/github-egress.service <<'UNIT'
[Unit]
Description=Kilo GitHub egress
Wants=network-online.target
After=network-online.target
ConditionPathExists=/etc/kilo/github-egress.env

[Service]
EnvironmentFile=/etc/kilo/github-egress.env
ExecStart=/usr/local/bin/node /opt/github-egress/server.mjs
Restart=always
RestartSec=2
User=kilo-egress
Group=kilo-egress
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT

install -d -m 0755 /opt/aws/amazon-cloudwatch-agent/etc
cat >/opt/aws/amazon-cloudwatch-agent/etc/egress.json <<'CWCFG'
{
  "agent": { "run_as_user": "root" },
  "logs": {
    "logs_collected": {
      "journald": {
        "collect_list": [
          {
            "units": ["github-egress.service"],
            "log_group_name": "${EGRESS_LOG_GROUP_NAME}",
            "log_stream_name": "{instance_id}"
          }
        ]
      }
    },
    "force_flush_interval": 5
  }
}
CWCFG

systemctl enable github-egress.service amazon-cloudwatch-agent.service
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/egress.json

# Local smoke check of the installed bundle confined identically to github-egress.service
# (non-root, read-only rootfs, private devices/tmp, null stdio) without touching /etc/kilo/github-egress.env.
systemd-run \
  --no-block \
  --unit=github-egress-smoke \
  --service-type=simple \
  --property=DefaultDependencies=no \
  --property=User=kilo-egress \
  --property=Group=kilo-egress \
  --property=NoNewPrivileges=yes \
  --property=ProtectSystem=strict \
  --property=ProtectHome=yes \
  --property=PrivateTmp=yes \
  --property=PrivateDevices=yes \
  --property=StandardOutput=null \
  --property=StandardError=null \
  --setenv=GITHUB_EGRESS_PUBLIC_URL=https://smoke.example.invalid \
  --setenv=GITHUB_EGRESS_PORT=18080 \
  /usr/local/bin/node /opt/github-egress/server.mjs
SMOKE_OK=0
for _ in \$(seq 1 20); do
  if [ "\$(curl -fsS --max-time 2 http://127.0.0.1:18080/healthz 2>/dev/null || true)" = "ok" ]; then
    SMOKE_OK=1
    break
  fi
  sleep 0.5
done
test "\$SMOKE_OK" -eq 1
AUTH_STATUS="\$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'x-kilo-org: 00000000-0000-0000-0000-000000000001' http://127.0.0.1:18080/smoke/api.github.com/repos/o/r)"
test "\$AUTH_STATUS" = "401"
HOST_STATUS="\$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18080/smoke/not-allowed.example/)"
test "\$HOST_STATUS" = "403"
systemctl stop github-egress-smoke.service
systemctl reset-failed github-egress-smoke.service >/dev/null 2>&1 || true

test ! -e /etc/kilo/github-egress.env

cloud-init clean --logs
trap - EXIT
echo "KILO-BAKE-OK:${BUILD_KEY}"
sync
# Give the host poll loop time to observe KILO-BAKE-OK on Nitro live serial console before poweroff clears it.
sleep ${POWEROFF_FLUSH_SECONDS}
systemctl poweroff
EOF

log "launching isolated arm64 builder from ${BASE_AMI_ID} in subnet ${BAKE_SUBNET_ID}"
BUILDER_INSTANCE_ID="$(
  aws ec2 run-instances \
    --region "$AWS_REGION" \
    --image-id "$BASE_AMI_ID" \
    --instance-type t4g.small \
    --subnet-id "$BAKE_SUBNET_ID" \
    --security-group-ids "$BAKE_SG_ID" \
    --iam-instance-profile "Arn=${BUILDER_INSTANCE_PROFILE_ARN}" \
    --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=1" \
    --instance-initiated-shutdown-behavior stop \
    --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"Encrypted":true,"DeleteOnTermination":true,"VolumeType":"gp3","VolumeSize":20}}]' \
    --user-data "file://${USER_DATA_FILE}" \
    --tag-specifications \
      "ResourceType=instance,Tags=[{Key=Name,Value=github-egress-builder-${GIT_SHA}},{Key=Purpose,Value=${BUILDER_PURPOSE}},{Key=BuildKey,Value=${BUILD_KEY}}]" \
      "ResourceType=volume,Tags=[{Key=Purpose,Value=${BUILDER_PURPOSE}},{Key=BuildKey,Value=${BUILD_KEY}}]" \
    --query 'Instances[0].InstanceId' \
    --output text
)"
if [[ ! "$BUILDER_INSTANCE_ID" =~ ^i-[0-9a-f]+$ ]]; then
  die "unexpected builder instance ID: ${BUILDER_INSTANCE_ID}"
fi
log "builder instance ${BUILDER_INSTANCE_ID} launched; waiting up to ${BAKE_TIMEOUT_SECONDS}s for self-shutdown"

DEADLINE=$(( $(date +%s) + BAKE_TIMEOUT_SECONDS ))
STATE=""
REASON_CODE=""
CONSOLE_OK=0
LAST_CONSOLE=""

# Shared EC2 serial console poll for both the running wait loop and the post-stop check.
# Nitro clears --latest output once an instance stops, so live polling passes --latest while
# post-stop polling omits it to read persisted console output. Callers retain LAST_CONSOLE for
# diagnostics. Returns 0 when the KILO-BAKE-OK marker is observed, 1 otherwise; dies on
# KILO-BAKE-FAILED.
check_builder_console() {
  local phase="$1"
  local use_latest="$2"
  local output
  local err
  local args=(
    ec2 get-console-output
    --region "$AWS_REGION"
    --instance-id "$BUILDER_INSTANCE_ID"
    --query Output
    --output text
  )
  if [[ "$use_latest" -eq 1 ]]; then
    args+=(--latest)
  fi
  if ! output="$(aws "${args[@]}" 2>"$AWS_ERR_FILE")"; then
    err="$(tr '\n' ' ' < "$AWS_ERR_FILE")"
    log "WARN: ec2 get-console-output failed for ${BUILDER_INSTANCE_ID}: ${err}"
    return 1
  fi
  if [[ -n "$output" && "$output" != "None" ]]; then
    LAST_CONSOLE="$output"
  fi
  if [[ "$output" == *"KILO-BAKE-FAILED:${BUILD_KEY}"* ]]; then
    printf '%s\n' "$output" | tail -n 80 >&2
    die "builder ${BUILDER_INSTANCE_ID} reported KILO-BAKE-FAILED"
  fi
  if [[ "$output" == *"KILO-BAKE-OK:${BUILD_KEY}"* ]]; then
    if [[ "$phase" == "running" && "$CONSOLE_OK" -eq 0 ]]; then
      log "observed KILO-BAKE-OK:${BUILD_KEY} on builder console; waiting for clean poweroff"
    fi
    CONSOLE_OK=1
    return 0
  fi
  return 1
}
while true; do
  if ! INFO="$(
    aws ec2 describe-instances \
      --region "$AWS_REGION" \
      --instance-ids "$BUILDER_INSTANCE_ID" \
      --query 'Reservations[0].Instances[0].{State:State.Name,ReasonCode:StateReason.Code}' \
      --output json 2>"$AWS_ERR_FILE"
  )"; then
    log "WARN: ec2 describe-instances failed for ${BUILDER_INSTANCE_ID}: $(tr '\n' ' ' < "$AWS_ERR_FILE")"
    if (( $(date +%s) >= DEADLINE )); then
      die "builder ${BUILDER_INSTANCE_ID} describe-instances failed past deadline"
    fi
    # Keep polling the live console so transient API errors do not shrink the poweroff window.
    if [[ "$CONSOLE_OK" -ne 1 ]]; then
      check_builder_console running 1 || true
    fi
    sleep "$POLL_INTERVAL_SECONDS"
    continue
  fi
  STATE="$(printf '%s' "$INFO" | jq -r '.State // ""')"
  REASON_CODE="$(printf '%s' "$INFO" | jq -r '.ReasonCode // ""')"
  if [[ "$STATE" == "stopped" ]]; then
    if [[ "$CONSOLE_OK" -ne 1 ]]; then
      check_builder_console stopped 0 || true
    fi
    break
  fi
  if [[ "$STATE" == "terminated" || "$STATE" == "shutting-down" ]]; then
    die "builder ${BUILDER_INSTANCE_ID} unexpectedly entered state ${STATE} (${REASON_CODE})"
  fi
  # Poll live serial console while running: Nitro clears --latest output once an instance stops.
  if [[ "$CONSOLE_OK" -ne 1 ]]; then
    check_builder_console running 1 || true
  fi
  if (( $(date +%s) >= DEADLINE )); then
    printf '%s\n' "$LAST_CONSOLE" | tail -n 80 >&2
    die "builder ${BUILDER_INSTANCE_ID} did not stop within ${BAKE_TIMEOUT_SECONDS}s (last state=${STATE})"
  fi
  sleep "$POLL_INTERVAL_SECONDS"
done

if [[ "$REASON_CODE" != "Client.InstanceInitiatedShutdown" ]]; then
  die "builder ${BUILDER_INSTANCE_ID} stopped without Client.InstanceInitiatedShutdown (reason=${REASON_CODE})"
fi

if [[ "$CONSOLE_OK" -ne 1 ]]; then
  log "builder stopped cleanly (${REASON_CODE}); checking post-stop console for KILO-BAKE-OK:${BUILD_KEY}"
  CONSOLE_DEADLINE=$(( $(date +%s) + CONSOLE_POLL_SECONDS ))
  while true; do
    if check_builder_console stopped 0; then
      break
    fi
    if (( $(date +%s) >= CONSOLE_DEADLINE )); then
      break
    fi
    sleep "$POLL_INTERVAL_SECONDS"
  done
fi

if [[ "$CONSOLE_OK" -ne 1 ]]; then
  printf '%s\n' "$LAST_CONSOLE" | tail -n 80 >&2
  die "builder ${BUILDER_INSTANCE_ID} console output missing KILO-BAKE-OK:${BUILD_KEY}"
fi

AMI_SUFFIX="$(date -u +%Y%m%d%H%M%S)"
AMI_NAME="github-egress-${GIT_SHA}-${BUILD_KEY:0:12}-${AMI_SUFFIX}"
log "creating AMI ${AMI_NAME} from ${BUILDER_INSTANCE_ID}"
AMI_ID="$(
  aws ec2 create-image \
    --region "$AWS_REGION" \
    --instance-id "$BUILDER_INSTANCE_ID" \
    --name "$AMI_NAME" \
    --description "Kilo GitHub egress arm64 AL2023 (${GIT_SHA}, Node ${NODE_VERSION})" \
    --tag-specifications \
      "ResourceType=image,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Purpose,Value=${IMAGE_PURPOSE}},{Key=BuildKey,Value=${BUILD_KEY}},{Key=GitSha,Value=${GIT_SHA}},{Key=BundleSha256,Value=${ACTUAL_BUNDLE_SHA256}},{Key=BaseAmi,Value=${BASE_AMI_ID}},{Key=NodeVersion,Value=${NODE_VERSION}}]" \
      "ResourceType=snapshot,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Purpose,Value=${IMAGE_PURPOSE}},{Key=BuildKey,Value=${BUILD_KEY}},{Key=GitSha,Value=${GIT_SHA}}]" \
    --query 'ImageId' \
    --output text
)"
if [[ ! "$AMI_ID" =~ ^ami-[0-9a-f]+$ ]]; then
  die "unexpected AMI ID from create-image: ${AMI_ID}"
fi

log "waiting for AMI ${AMI_ID} to become available"
aws ec2 wait image-available --region "$AWS_REGION" --image-ids "$AMI_ID"
log "AMI ${AMI_ID} is available"
printf '%s\n' "$AMI_ID"
