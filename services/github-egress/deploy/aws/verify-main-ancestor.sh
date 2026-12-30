#!/usr/bin/env bash
# Verifies that the checked-out commit (and optional SOURCE_SHA input) is an
# exact 40-char commit SHA that is an ancestor of refs/remotes/origin/main.
# Runs from the trusted workflow revision before any candidate code executes
# or any AWS OIDC deploy credentials are assumed.
set -euo pipefail

REPO_DIR="${REPO_DIR:-.}"
SOURCE_SHA="${SOURCE_SHA:-}"
MAIN_REF="${MAIN_REF:-refs/remotes/origin/main}"

die() {
  printf '[verify-main-ancestor] ERROR: %s\n' "$*" >&2
  exit 1
}

if [[ -n "$SOURCE_SHA" ]] && [[ ! "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  die "SOURCE_SHA must be a 40-character lowercase hex commit SHA (got: ${SOURCE_SHA})"
fi

# ANCESTRY_ONLY=1 proves SOURCE_SHA is on origin/main for callers whose
# checked-out tree is a shallow WORKSPACE_DIR while a sparse helper checkout in
# REPO_DIR carries the full commit history. It still verifies that the
# candidate checkout's HEAD is exactly SOURCE_SHA, so the tree that builds is
# the commit proven to be on main.
if [[ "${ANCESTRY_ONLY:-}" == 1 ]]; then
  [[ -n "$SOURCE_SHA" ]] || die "ANCESTRY_ONLY=1 requires SOURCE_SHA"
  [[ -n "${WORKSPACE_DIR:-}" ]] || die "ANCESTRY_ONLY=1 requires WORKSPACE_DIR"
  resolved_sha="$SOURCE_SHA"
  checked_out_sha="$(git -C "$WORKSPACE_DIR" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" \
    || die "unable to resolve HEAD commit in ${WORKSPACE_DIR}"
  if [[ "$checked_out_sha" != "$resolved_sha" ]]; then
    die "checked-out HEAD (${checked_out_sha}) does not match SOURCE_SHA (${SOURCE_SHA})"
  fi
  git -C "$REPO_DIR" cat-file -e "${resolved_sha}^{commit}" 2>/dev/null \
    || die "unable to resolve SOURCE_SHA commit ${resolved_sha} in ${REPO_DIR} (ensure the helper checkout fetched full history)"
else
  resolved_sha="$(git -C "$REPO_DIR" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" \
    || die "unable to resolve HEAD commit in ${REPO_DIR}"

  if [[ -n "$SOURCE_SHA" ]] && [[ "$resolved_sha" != "$SOURCE_SHA" ]]; then
    die "checked-out HEAD (${resolved_sha}) does not match SOURCE_SHA (${SOURCE_SHA})"
  fi
fi

main_sha="$(git -C "$REPO_DIR" rev-parse --verify "${MAIN_REF}^{commit}" 2>/dev/null)" \
  || die "unable to resolve main ref ${MAIN_REF} (ensure fetch-depth: 0 fetched origin/main)"

if ! git -C "$REPO_DIR" merge-base --is-ancestor "$resolved_sha" "$main_sha"; then
  die "commit ${resolved_sha} is not an ancestor of ${MAIN_REF} (${main_sha})"
fi

printf '%s\n' "$resolved_sha"
