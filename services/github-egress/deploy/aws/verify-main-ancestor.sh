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

resolved_sha="$(git -C "$REPO_DIR" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" \
  || die "unable to resolve HEAD commit in ${REPO_DIR}"

if [[ -n "$SOURCE_SHA" ]] && [[ "$resolved_sha" != "$SOURCE_SHA" ]]; then
  die "checked-out HEAD (${resolved_sha}) does not match SOURCE_SHA (${SOURCE_SHA})"
fi

main_sha="$(git -C "$REPO_DIR" rev-parse --verify "${MAIN_REF}^{commit}" 2>/dev/null)" \
  || die "unable to resolve main ref ${MAIN_REF} (ensure fetch-depth: 0 fetched origin/main)"

if ! git -C "$REPO_DIR" merge-base --is-ancestor "$resolved_sha" "$main_sha"; then
  die "commit ${resolved_sha} is not an ancestor of ${MAIN_REF} (${main_sha})"
fi

printf '%s\n' "$resolved_sha"
