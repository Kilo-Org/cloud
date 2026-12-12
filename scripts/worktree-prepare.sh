#!/usr/bin/env bash
set -euo pipefail
# Installs dependencies and prepares this worktree's own local environment.

if command -v direnv >/dev/null 2>&1 && [ -f .envrc ]; then
  echo "==> Authorizing this worktree's root direnv config…"
  direnv allow .
fi

if command -v nvm &>/dev/null || [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  echo "==> Switching to correct Node version…"
  # nvm is a shell function, not a binary — source it if needed
  if ! command -v nvm &>/dev/null; then
    source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  fi
  nvm use
fi

echo "==> Installing dependencies…"
pnpm install

echo "==> Preparing this worktree's local environment…"
pnpm dev:setup-env

if command -v direnv >/dev/null 2>&1 && [ -f apps/mobile/.envrc ]; then
  echo "==> Authorizing this worktree's mobile direnv config…"
  direnv allow ./apps/mobile
fi

echo "==> Syncing Next.js development env…"
pnpm dev:env -y nextjs

echo "==> Worktree ready."
