#!/usr/bin/env bash
# Deploy an approved AMI and template to the github-egress CloudFormation stack via an inspected
# change set, verify live health without sending negative probes (preserving DenialAlarm), auto-roll
# back on post-rollout verification failure, and prune excess old AMIs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

AWS_REGION="${AWS_REGION:-us-east-1}"
STACK_NAME="${STACK_NAME:-github-egress}"
TEMPLATE_PATH="${TEMPLATE_PATH:-${SCRIPT_DIR}/template.egress.json}"
BOOTSTRAP_TEMPLATE_PATH="${BOOTSTRAP_TEMPLATE_PATH:-}"
STACK_POLICY_PATH="${STACK_POLICY_PATH:-${SCRIPT_DIR}/stack-policy.json}"
AMI_ID="${AMI_ID:?AMI_ID is required}"
KEEP_AMIS="${KEEP_AMIS:-5}"
POLL_INTERVAL_SECONDS="${POLL_INTERVAL_SECONDS:-5}"
CHANGESET_POLL_SECONDS="${CHANGESET_POLL_SECONDS:-180}"
LOG_POLL_SECONDS="${LOG_POLL_SECONDS:-60}"
HEALTH_POLL_SECONDS="${HEALTH_POLL_SECONDS:-60}"
PUBLIC_HEALTH_POLL_SECONDS="${PUBLIC_HEALTH_POLL_SECONDS:-45}"

log() {
  echo "[deploy-egress] $*" >&2
}

die() {
  echo "[deploy-egress] ERROR: $*" >&2
  exit 1
}

if [[ "$AWS_REGION" != "us-east-1" ]]; then
  die "AWS_REGION must be us-east-1 (got ${AWS_REGION})"
fi

if [[ ! "$AMI_ID" =~ ^ami-[0-9a-f]+$ ]]; then
  die "invalid AMI_ID: ${AMI_ID}"
fi

if [[ ! -f "$TEMPLATE_PATH" ]]; then
  die "template not found at ${TEMPLATE_PATH}"
fi

# The egress event prefix lives in the template metadata so deploy verification cannot drift from
# the service's structured log names. Legacy templates without the metadata keep the old prefix.
EVENT_PREFIX="$(jq -r '.Metadata.KiloEventPrefix // ""' "$TEMPLATE_PATH")"
if [[ -z "$EVENT_PREFIX" ]]; then
  EVENT_PREFIX="github_egress_"
fi

REPO_ROOT="${SCRIPT_DIR}/../../../.."
NODE_METADATA_GIT_DIR=""
if [[ -d "${REPO_ROOT}/.git" || -f "${REPO_ROOT}/.git" ]]; then
  NODE_METADATA_GIT_DIR="$REPO_ROOT"
elif [[ -d ".git" || -f ".git" ]]; then
  NODE_METADATA_GIT_DIR="."
fi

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

# The published AMI Purpose tag lives in the template metadata and must match the CI bootstrap
# pruning condition so deploy cannot drift from baking. Legacy templates without the metadata
# derive the value from the validated bootstrap condition.
IMAGE_PURPOSE="$(jq -r '.Metadata.KiloImagePurpose // ""' "$TEMPLATE_PATH")"
if [[ -z "$IMAGE_PURPOSE" ]]; then
  IMAGE_PURPOSE="$PRUNE_OLD_EGRESS_AMIS_PURPOSE"
elif [[ ! "$IMAGE_PURPOSE" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "invalid Metadata.KiloImagePurpose in ${TEMPLATE_PATH}: ${IMAGE_PURPOSE}"
elif [[ "$IMAGE_PURPOSE" != "$PRUNE_OLD_EGRESS_AMIS_PURPOSE" ]]; then
  die "AMI Purpose mismatch in ${TEMPLATE_PATH}: Metadata.KiloImagePurpose=${IMAGE_PURPOSE} PruneOldEgressAmis=${PRUNE_OLD_EGRESS_AMIS_PURPOSE}"
fi

if [[ ! -f "$STACK_POLICY_PATH" ]]; then
  die "stack policy not found at ${STACK_POLICY_PATH}"
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# 1. Fail closed unless the checked-in stack policy is active on the stack.
EXPECTED_POLICY="$(jq -cS . "$STACK_POLICY_PATH")"
# Derive the modifiable resource allow-list from the stack policy so change-set inspection cannot
# drift from the checked-in policy. Fail closed before calling AWS on malformed or empty Allow rules.
ALLOWED_MODIFY_IDS="$(
  printf '%s' "$EXPECTED_POLICY" | jq -ce '
    if (.Statement | type) != "array" then
      error("stack policy .Statement must be an array")
    end
    | [
        .Statement[]
        | select(.Effect == "Allow")
        | if .Action != "Update:Modify" then
            error("Allow statement must use Action Update:Modify")
          else
            (if (.Resource | type) == "string" then [.Resource]
             elif (.Resource | type) == "array" then .Resource
             else error("Allow statement Resource must be a string or array of strings")
             end)
            | if length == 0 then error("Allow statement must name at least one resource") else .[] end
            | if (type != "string") or (test("^LogicalResourceId/[^/]+$") | not) then
                error("Allow statement Resource must be LogicalResourceId/<id>")
              else sub("^LogicalResourceId/"; "") end
          end
      ]
    | unique
    | if length == 0 then error("stack policy allows no modifiable resources") else . end
  '
)" || die "failed to derive allowed modify resources from ${STACK_POLICY_PATH}"
LIVE_POLICY_RAW="$(
  aws cloudformation get-stack-policy \
    --region "$AWS_REGION" \
    --stack-name "$STACK_NAME" \
    --query 'StackPolicyBody' \
    --output text
)"
if [[ -z "$LIVE_POLICY_RAW" || "$LIVE_POLICY_RAW" == "None" ]]; then
  die "stack ${STACK_NAME} has no stack policy; apply ${STACK_POLICY_PATH} first"
fi
LIVE_POLICY="$(printf '%s' "$LIVE_POLICY_RAW" | jq -cS .)"
if [[ "$LIVE_POLICY" != "$EXPECTED_POLICY" ]]; then
  die "live stack policy on ${STACK_NAME} does not match ${STACK_POLICY_PATH}"
fi
log "verified active stack policy matches ${STACK_POLICY_PATH}"

# 2. Capture pre-deploy stack state, parameters, template, and NAT EIPs.
STACK_JSON="$(
  aws cloudformation describe-stacks \
    --region "$AWS_REGION" \
    --stack-name "$STACK_NAME" \
    --query 'Stacks[0]' \
    --output json
)"
PREV_AMI_ID="$(printf '%s' "$STACK_JSON" | jq -r '.Parameters[] | select(.ParameterKey == "AmiId") | .ParameterValue')"
PUBLIC_URL="$(printf '%s' "$STACK_JSON" | jq -r '.Parameters[] | select(.ParameterKey == "PublicUrl") | .ParameterValue')"
EIP_A_BEFORE="$(printf '%s' "$STACK_JSON" | jq -r '.Outputs[] | select(.OutputKey == "EgressAddressA") | .OutputValue')"
EIP_B_BEFORE="$(printf '%s' "$STACK_JSON" | jq -r '.Outputs[] | select(.OutputKey == "EgressAddressB") | .OutputValue')"
LOG_GROUP_NAME="$(printf '%s' "$STACK_JSON" | jq -r '.Outputs[] | select(.OutputKey == "LogGroupName") | .OutputValue')"

if [[ -z "$PREV_AMI_ID" || -z "$PUBLIC_URL" || -z "$EIP_A_BEFORE" || -z "$EIP_B_BEFORE" ]]; then
  die "failed to read required parameters/outputs from stack ${STACK_NAME}"
fi

RESOURCES_JSON="$(
  aws cloudformation describe-stack-resources \
    --region "$AWS_REGION" \
    --stack-name "$STACK_NAME" \
    --query 'StackResources' \
    --output json
)"
TARGET_GROUP_ARN="$(printf '%s' "$RESOURCES_JSON" | jq -r '.[] | select(.LogicalResourceId == "TargetGroup") | .PhysicalResourceId')"
LAUNCH_TEMPLATE_ID="$(printf '%s' "$RESOURCES_JSON" | jq -r '.[] | select(.LogicalResourceId == "LaunchTemplate") | .PhysicalResourceId')"

if [[ -z "$TARGET_GROUP_ARN" || -z "$LAUNCH_TEMPLATE_ID" ]]; then
  die "failed to resolve TargetGroup or LaunchTemplate from stack ${STACK_NAME}"
fi

PREV_TEMPLATE_FILE="${TMP_DIR}/prev-template.json"
aws cloudformation get-template \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --template-stage Original \
  --query 'TemplateBody' \
  --output json >"$PREV_TEMPLATE_FILE"

BUILD_PARAMS_JSON() {
  local target_ami="$1"
  printf '%s' "$STACK_JSON" | jq -c --arg ami "$target_ami" '
    [
      .Parameters[]
      | if .ParameterKey == "AmiId" then
          { ParameterKey: "AmiId", ParameterValue: $ami }
        else
          { ParameterKey: .ParameterKey, UsePreviousValue: true }
        end
    ]
  '
}

CHANGESET_RESULT=""

# Runs with set -e active (never wrap callers in set +e or `if !`). Sets CHANGESET_RESULT to
# "approved" or "no_changes" on success, and dies immediately on any AWS/jq/policy/timeout error.
create_and_inspect_changeset() {
  local cs_name="$1"
  local template_file="$2"
  local target_ami="$3"
  CHANGESET_RESULT=""

  local params_json
  params_json="$(BUILD_PARAMS_JSON "$target_ami")" || die "failed to build CloudFormation parameters for ${target_ami}"

  aws cloudformation create-change-set \
    --region "$AWS_REGION" \
    --stack-name "$STACK_NAME" \
    --change-set-name "$cs_name" \
    --change-set-type UPDATE \
    --template-body "file://${template_file}" \
    --capabilities CAPABILITY_IAM \
    --parameters "$params_json" >/dev/null \
    || die "create-change-set failed for ${cs_name}"

  local cs_json status reason
  local cs_deadline=$(( $(date +%s) + CHANGESET_POLL_SECONDS ))
  while true; do
    cs_json="$(
      aws cloudformation describe-change-set \
        --region "$AWS_REGION" \
        --stack-name "$STACK_NAME" \
        --change-set-name "$cs_name" \
        --output json
    )" || die "describe-change-set failed for ${cs_name}"
    status="$(printf '%s' "$cs_json" | jq -r '.Status // empty')" \
      || die "failed to parse change set status for ${cs_name}"
    reason="$(printf '%s' "$cs_json" | jq -r '.StatusReason // ""')" \
      || die "failed to parse change set status reason for ${cs_name}"
    case "$status" in
      CREATE_COMPLETE)
        break
        ;;
      FAILED)
        aws cloudformation delete-change-set \
          --region "$AWS_REGION" \
          --stack-name "$STACK_NAME" \
          --change-set-name "$cs_name" >/dev/null 2>&1 || true
        if [[ "$reason" == *"didn't contain changes"* || "$reason" == *"No updates are to be performed"* ]]; then
          CHANGESET_RESULT="no_changes"
          return 0
        fi
        die "change set ${cs_name} failed: ${reason}"
        ;;
      *)
        if (( $(date +%s) >= cs_deadline )); then
          aws cloudformation delete-change-set \
            --region "$AWS_REGION" \
            --stack-name "$STACK_NAME" \
            --change-set-name "$cs_name" >/dev/null 2>&1 || true
          die "timed out waiting for change set ${cs_name} (last status=${status})"
        fi
        sleep "$POLL_INTERVAL_SECONDS"
        ;;
    esac
  done

  local change_count
  change_count="$(printf '%s' "$cs_json" | jq -r '(.Changes // []) | length')" \
    || die "failed to parse change set Changes for ${cs_name}"
  if [[ ! "$change_count" =~ ^[1-9][0-9]*$ ]]; then
    aws cloudformation delete-change-set \
      --region "$AWS_REGION" \
      --stack-name "$STACK_NAME" \
      --change-set-name "$cs_name" >/dev/null 2>&1 || true
    die "change set ${cs_name} completed with unexpected change count (${change_count})"
  fi

  # Fail closed on any disallowed resource, action, or replacement.
  # CloudFormation marks EgressGroupA/EgressGroupB Replacement=Conditional when LaunchTemplate.LatestVersionNumber
  # updates dynamically; allow Conditional on those two ASGs only when LaunchTemplate.LatestVersionNumber is the
  # sole conditional recreation cause (stack-policy.json also denies Update:Replace at execution time).
  local violations
  violations="$(
    printf '%s' "$cs_json" | jq -r --argjson allowed_modify "$ALLOWED_MODIFY_IDS" '
      def allowed_asg_conditional:
        (.LogicalResourceId == "EgressGroupA" or .LogicalResourceId == "EgressGroupB")
        and (.Replacement == "Conditional")
        and ((.Details // []) | length > 0)
        and ((.Details // []) | all((.Target.RequiresRecreation // "Never") != "Always"))
        and (
          [(.Details // [])[] | select((.Target.RequiresRecreation // "Never") == "Conditionally")]
          | (length > 0 and all(.CausingEntity == "LaunchTemplate.LatestVersionNumber"))
        );
      .Changes[]?.ResourceChange
      | select(
          (.Action != "Modify")
          or ((.LogicalResourceId as $id | $allowed_modify | index($id)) == null)
          or (((.Replacement // "False") != "False") and (allowed_asg_conditional | not))
        )
      | "\(.Action) \(.LogicalResourceId) (Replacement=\(.Replacement // "None"))"
    '
  )" || die "failed to inspect change set ${cs_name}"
  if [[ -n "$violations" ]]; then
    aws cloudformation delete-change-set \
      --region "$AWS_REGION" \
      --stack-name "$STACK_NAME" \
      --change-set-name "$cs_name" >/dev/null 2>&1 || true
    die "change set ${cs_name} contains disallowed infrastructure changes (apply manually with admin review): ${violations}"
  fi

  local summary
  summary="$(
    printf '%s' "$cs_json" | jq -r '.Changes[]?.ResourceChange | "\(.Action) \(.LogicalResourceId) (Replacement=\(.Replacement // "False"))"'
  )" || die "failed to summarize change set ${cs_name}"
  log "approved change set ${cs_name}: ${summary//$'\n'/, }"
  CHANGESET_RESULT="approved"
  return 0
}

# Note: called in conditional contexts (`if ! verify_live_stack` / `|| die`), which disables
# Bash errexit inside the function; every AWS/jq call therefore checks its exit status explicitly.
verify_live_stack() {
  local expected_ami="$1"
  local deploy_start_ms="$2"
  local check_logs="$3"
  local before_instances="${4:-}"

  local latest_lt_version
  if ! latest_lt_version="$(
    aws ec2 describe-launch-templates \
      --region "$AWS_REGION" \
      --launch-template-ids "$LAUNCH_TEMPLATE_ID" \
      --query 'LaunchTemplates[0].LatestVersionNumber' \
      --output text
  )"; then
    log "verification failed: describe-launch-templates failed for ${LAUNCH_TEMPLATE_ID}"
    return 1
  fi
  if [[ ! "$latest_lt_version" =~ ^[1-9][0-9]*$ ]]; then
    log "verification failed: unexpected launch template version '${latest_lt_version}' for ${LAUNCH_TEMPLATE_ID}"
    return 1
  fi

  # Verify both ASGs have 1 InService instance on the expected AMI + latest LT version.
  local asgs_json
  if ! asgs_json="$(
    aws autoscaling describe-auto-scaling-groups \
      --region "$AWS_REGION" \
      --auto-scaling-group-names "${STACK_NAME}-egress-a" "${STACK_NAME}-egress-b" \
      --query 'AutoScalingGroups' \
      --output json
  )"; then
    log "verification failed: describe-auto-scaling-groups failed"
    return 1
  fi

  local instance_ids=()
  for group_name in "${STACK_NAME}-egress-a" "${STACK_NAME}-egress-b"; do
    local group_instances
    if ! group_instances="$(
      printf '%s' "$asgs_json" | jq -c --arg name "$group_name" '
        .[] | select(.AutoScalingGroupName == $name)
        | [.Instances[] | select(.LifecycleState == "InService")]
      '
    )"; then
      log "verification failed: could not parse instances for ${group_name}"
      return 1
    fi
    local count
    if ! count="$(printf '%s' "$group_instances" | jq 'length')"; then
      log "verification failed: could not count InService instances for ${group_name}"
      return 1
    fi
    if [[ "$count" != "1" ]]; then
      log "verification failed: ${group_name} has ${count} InService instances (expected 1)"
      return 1
    fi
    local inst_id inst_lt_ver
    inst_id="$(printf '%s' "$group_instances" | jq -r '.[0].InstanceId')" || return 1
    inst_lt_ver="$(printf '%s' "$group_instances" | jq -r '.[0].LaunchTemplate.Version // ""')" || return 1
    if [[ "$inst_lt_ver" != "$latest_lt_version" ]]; then
      log "verification failed: ${group_name} instance ${inst_id} is on LT v${inst_lt_ver}, expected v${latest_lt_version}"
      return 1
    fi
    instance_ids+=("$inst_id")
  done

  # Confirm both instances are actually running expected_ami.
  local inst_amis_json
  if ! inst_amis_json="$(
    aws ec2 describe-instances \
      --region "$AWS_REGION" \
      --instance-ids "${instance_ids[@]}" \
      --query 'Reservations[].Instances[].{Id:InstanceId,ImageId:ImageId,State:State.Name}' \
      --output json
  )"; then
    log "verification failed: describe-instances failed for ${instance_ids[*]}"
    return 1
  fi
  for inst_id in "${instance_ids[@]}"; do
    local actual_ami actual_state
    actual_ami="$(printf '%s' "$inst_amis_json" | jq -r --arg id "$inst_id" '.[] | select(.Id == $id) | .ImageId')" || return 1
    actual_state="$(printf '%s' "$inst_amis_json" | jq -r --arg id "$inst_id" '.[] | select(.Id == $id) | .State')" || return 1
    if [[ "$actual_state" != "running" || "$actual_ami" != "$expected_ami" ]]; then
      log "verification failed: instance ${inst_id} state=${actual_state} image=${actual_ami} (expected running/${expected_ami})"
      return 1
    fi
  done

  # Wait until ALB TargetGroup has exactly these 2 healthy active instances. Old terminated instances
  # may remain in state "draining" during the target group's 300s deregistration delay without
  # receiving new traffic; any non-draining target outside the 2 new healthy instances fails.
  local health_deadline=$(( $(date +%s) + HEALTH_POLL_SECONDS ))
  local expected_sorted
  expected_sorted="$(printf '%s\n' "${instance_ids[@]}" | sort | jq -R . | jq -s -c .)" || return 1
  while true; do
    local tg_json="" healthy_sorted="" active_targets=""
    if tg_json="$(
      aws elbv2 describe-target-health \
        --region "$AWS_REGION" \
        --target-group-arn "$TARGET_GROUP_ARN" \
        --query 'TargetHealthDescriptions' \
        --output json 2>/dev/null
    )"; then
      active_targets="$(
        printf '%s' "$tg_json" | jq '[.[] | select(.TargetHealth.State != "draining")] | length' 2>/dev/null || true
      )"
      healthy_sorted="$(
        printf '%s' "$tg_json" | jq -c '[.[] | select(.TargetHealth.State == "healthy") | .Target.Id] | sort' 2>/dev/null || true
      )"
      if [[ "$active_targets" == "2" && "$healthy_sorted" == "$expected_sorted" ]]; then
        break
      fi
    fi
    if (( $(date +%s) >= health_deadline )); then
      log "verification failed: target group health mismatch (active=${active_targets}, healthy=${healthy_sorted}, expected=${expected_sorted})"
      return 1
    fi
    sleep "$POLL_INTERVAL_SECONDS"
  done

  # Confirm both NAT Elastic IPs are completely unchanged.
  local stack_after eip_a_after eip_b_after
  if ! stack_after="$(
    aws cloudformation describe-stacks \
      --region "$AWS_REGION" \
      --stack-name "$STACK_NAME" \
      --query 'Stacks[0].Outputs' \
      --output json
  )"; then
    log "verification failed: describe-stacks failed during post-deploy EIP check"
    return 1
  fi
  eip_a_after="$(printf '%s' "$stack_after" | jq -r '.[] | select(.OutputKey == "EgressAddressA") | .OutputValue')" || return 1
  eip_b_after="$(printf '%s' "$stack_after" | jq -r '.[] | select(.OutputKey == "EgressAddressB") | .OutputValue')" || return 1
  if [[ "$eip_a_after" != "$EIP_A_BEFORE" || "$eip_b_after" != "$EIP_B_BEFORE" ]]; then
    log "verification failed: NAT EIP changed (before=${EIP_A_BEFORE},${EIP_B_BEFORE} after=${eip_a_after},${eip_b_after})"
    return 1
  fi

  # Positive-only live HTTPS health check with bounded retry (zero negative probes, preserving
  # DenialAlarm, and avoiding false rollbacks on transient edge/DNS errors).
  local public_health_deadline=$(( $(date +%s) + PUBLIC_HEALTH_POLL_SECONDS ))
  local health_body=""
  while true; do
    health_body="$(curl -fsS --max-time 10 "${PUBLIC_URL%/}/healthz" 2>/dev/null || true)"
    if [[ "$health_body" == "ok" ]]; then
      break
    fi
    if (( $(date +%s) >= public_health_deadline )); then
      log "verification failed: GET ${PUBLIC_URL%/}/healthz returned '${health_body}' (expected 'ok')"
      return 1
    fi
    sleep "$POLL_INTERVAL_SECONDS"
  done

  # Confirm CloudWatch Logs received fresh ${EVENT_PREFIX}* journald events from every newly
  # replaced instance (skipping unchanged instances so metadata-only ASG updates on an idle fleet
  # do not trigger false rollbacks).
  if [[ "$check_logs" == "true" ]]; then
    local replaced_ids=()
    for inst_id in "${instance_ids[@]}"; do
      if [[ " ${before_instances} " != *" ${inst_id} "* ]]; then
        replaced_ids+=("$inst_id")
      fi
    done
    if [[ "${#replaced_ids[@]}" -gt 0 ]]; then
      local log_deadline=$(( $(date +%s) + LOG_POLL_SECONDS ))
      while true; do
        local missing=0
        for inst_id in "${replaced_ids[@]}"; do
          local matched
          matched="$(
            aws logs filter-log-events \
              --region "$AWS_REGION" \
              --log-group-name "$LOG_GROUP_NAME" \
              --log-stream-names "$inst_id" \
              --start-time "$deploy_start_ms" \
              --filter-pattern "{ \$.body.MESSAGE = \"*${EVENT_PREFIX}*\" }" \
              --limit 1 \
              --query 'length(events)' \
              --output text 2>/dev/null || echo "0"
          )"
          if [[ ! "$matched" =~ ^[1-9][0-9]*$ ]]; then
            missing=1
          fi
        done
        if [[ "$missing" -eq 0 ]]; then
          break
        fi
        if (( $(date +%s) >= log_deadline )); then
          log "verification failed: missing ${EVENT_PREFIX}* events in ${LOG_GROUP_NAME} for replaced instances ${replaced_ids[*]}"
          return 1
        fi
        sleep "$POLL_INTERVAL_SECONDS"
      done
    fi
  fi

  log "live verification passed: instances=${instance_ids[*]} ami=${expected_ami} eips=${eip_a_after},${eip_b_after}"
  return 0
}

# The waiter names only the final stack status, so print why resources failed since this deploy began.
wait_for_stack_update() {
  local since
  if aws cloudformation wait stack-update-complete \
    --region "$AWS_REGION" \
    --stack-name "$STACK_NAME"; then
    return 0
  fi
  since="$(jq -nr --argjson ms "$DEPLOY_START_MS" '$ms / 1000 | floor | todate | rtrimstr("Z")')"
  log "stack update failed; failure and rollback events since ${since}Z:"
  aws cloudformation describe-stack-events \
    --region "$AWS_REGION" \
    --stack-name "$STACK_NAME" \
    --max-items 100 \
    --output json \
    | jq -r --arg since "$since" '
        .StackEvents[]
        | select(.Timestamp >= $since and (.ResourceStatus | test("_FAILED$|ROLLBACK_IN_PROGRESS$")))
        | "\(.LogicalResourceId) \(.ResourceStatus): \(.ResourceStatusReason // "no reason given")"
      ' >&2 \
    || log "could not read the stack events"
  return 1
}

prune_old_amis() {
  local keep_count="$1"
  local current_ami="$2"
  local previous_ami="$3"

  local in_use_amis
  in_use_amis="$(
    aws ec2 describe-instances \
      --region "$AWS_REGION" \
      --filters "Name=instance-state-name,Values=pending,running,stopping,stopped" \
      --query 'Reservations[].Instances[].ImageId' \
      --output json
  )"

  local images_json
  images_json="$(
    aws ec2 describe-images \
      --region "$AWS_REGION" \
      --owners self \
      --filters "Name=tag:Purpose,Values=${IMAGE_PURPOSE}" \
      --query 'Images' \
      --output json
  )"

  local to_prune
  to_prune="$(
    printf '%s' "$images_json" | jq -c \
      --argjson keep "$keep_count" \
      --arg cur "$current_ami" \
      --arg prev "$previous_ami" \
      --argjson inUse "$in_use_amis" '
        sort_by(.CreationDate)
        | reverse
        | map({
            ImageId: .ImageId,
            Snapshots: [(.BlockDeviceMappings // [])[] | .Ebs.SnapshotId? | select(. != null)]
          })
        | .[$keep:][]
        | .ImageId as $id
        | select($id != $cur and $id != $prev and (($inUse | index($id)) == null))
      '
  )"

  if [[ -z "$to_prune" ]]; then
    return 0
  fi

  while IFS= read -r entry; do
    [[ -z "$entry" ]] && continue
    local old_ami
    old_ami="$(printf '%s' "$entry" | jq -r '.ImageId')"
    log "pruning old AMI ${old_ami}"
    aws ec2 deregister-image --region "$AWS_REGION" --image-id "$old_ami" >/dev/null
    while IFS= read -r snap_id; do
      [[ -z "$snap_id" || "$snap_id" == "null" ]] && continue
      log "deleting backing snapshot ${snap_id} for ${old_ami}"
      aws ec2 delete-snapshot --region "$AWS_REGION" --snapshot-id "$snap_id" >/dev/null || true
    done < <(printf '%s' "$entry" | jq -r '.Snapshots[]?')
  done <<<"$to_prune"
}

DEPLOY_START_MS=$(( $(date +%s) * 1000 ))
CS_NAME="github-egress-ci-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$(date -u +%Y%m%d%H%M%S)"
APPLIED_CHANGE=0

create_and_inspect_changeset "$CS_NAME" "$TEMPLATE_PATH" "$AMI_ID"

if [[ "$CHANGESET_RESULT" == "no_changes" ]]; then
  log "no stack changes required for AMI ${AMI_ID}; verifying current live stack"
  verify_live_stack "$AMI_ID" "$DEPLOY_START_MS" "false" || die "live stack verification failed on no-op deploy"
  prune_old_amis "$KEEP_AMIS" "$AMI_ID" "$PREV_AMI_ID"
  exit 0
fi

BEFORE_INSTANCE_IDS="$(
  aws autoscaling describe-auto-scaling-groups \
    --region "$AWS_REGION" \
    --auto-scaling-group-names "${STACK_NAME}-egress-a" "${STACK_NAME}-egress-b" \
    --query 'AutoScalingGroups[].Instances[?LifecycleState==`InService`].InstanceId' \
    --output text | tr '\t\n' '  '
)"

log "executing change set ${CS_NAME} (prev AMI=${PREV_AMI_ID} -> new AMI=${AMI_ID})"
aws cloudformation execute-change-set \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --change-set-name "$CS_NAME"
APPLIED_CHANGE=1

wait_for_stack_update || die "stack update of ${STACK_NAME} failed"
log "stack update complete for ${STACK_NAME}"

if ! verify_live_stack "$AMI_ID" "$DEPLOY_START_MS" "true" "$BEFORE_INSTANCE_IDS"; then
  if [[ "$APPLIED_CHANGE" -eq 1 ]]; then
    log "post-deploy verification failed; rolling back ${STACK_NAME} to previous AMI ${PREV_AMI_ID}"
    RB_CS_NAME="github-egress-rollback-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$(date -u +%Y%m%d%H%M%S)"
    create_and_inspect_changeset "$RB_CS_NAME" "$PREV_TEMPLATE_FILE" "$PREV_AMI_ID"
    if [[ "$CHANGESET_RESULT" == "approved" ]]; then
      aws cloudformation execute-change-set \
        --region "$AWS_REGION" \
        --stack-name "$STACK_NAME" \
        --change-set-name "$RB_CS_NAME"
      wait_for_stack_update || die "rollback of ${STACK_NAME} failed"
      log "rollback to ${PREV_AMI_ID} completed"
    else
      log "rollback change set reported no changes"
    fi
  fi
  die "post-deploy verification failed for AMI ${AMI_ID}"
fi

prune_old_amis "$KEEP_AMIS" "$AMI_ID" "$PREV_AMI_ID"
log "deployment succeeded for AMI ${AMI_ID}"
