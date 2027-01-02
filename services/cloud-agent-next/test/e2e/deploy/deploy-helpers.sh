#!/usr/bin/env bash
# Shared helpers for the Cloud Agent E2E deploy scripts. Source this file after
# SCRIPT_DIR and SERVICE_DIR are set.

print_command() {
  local arg
  local sep=""
  printf '+ ' >&2
  for arg in "$@"; do
    printf '%s%q' "$sep" "$arg" >&2
    sep=" "
  done
  printf '\n' >&2
}

run_service_command() {
  print_command cd "$SERVICE_DIR" '&&' "$@"
  (cd "$SERVICE_DIR" && "$@")
}

read_auth_file_secret() {
  local file="$1"
  local field="$2"
  node -e '
const fs = require("node:fs");
const file = process.argv[1];
const field = process.argv[2];
let text;
try {
  text = fs.readFileSync(file, "utf8");
} catch (error) {
  process.stderr.write(`Cannot read ${file}: ${error.message}\n`);
  process.exit(1);
}
let document;
try {
  document = JSON.parse(text);
} catch {
  process.stderr.write(`${file} is not valid JSON.\n`);
  process.exit(1);
}
const value = document && typeof document === "object" ? document[field] : undefined;
if (typeof value !== "string" || value.length === 0) {
  process.stderr.write(`${file} must contain a non-empty string "${field}".\n`);
  process.exit(1);
}
process.stdout.write(`${value}\u0001`);
' "$file" "$field"
}
