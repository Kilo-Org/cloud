#!/usr/bin/env bash
set -uo pipefail
export COREPACK_HOME="$HOME/.cache/node/corepack"
export CI=1
R="$HOME/work/cloud13701"
rm -rf "$R"; mkdir -p "$R"; cd "$R" || exit 1
git init -q
git remote add origin https://github.com/Kilo-Org/cloud.git
git fetch -q --depth=1 origin tmp/fix13701-verify
git checkout -q FETCH_HEAD
echo "HEAD=$(git rev-parse HEAD)"
if ! pnpm install --frozen-lockfile > /tmp/install.log 2>&1; then
  echo "FAIL install"; tail -30 /tmp/install.log; exit 1
fi
echo "install ok"
FAILS=0
run() {
  name=$1; shift
  if "$@" > "/tmp/$name.log" 2>&1; then echo "PASS $name"; else
    echo "FAIL $name"; tail -40 "/tmp/$name.log"; FAILS=$((FAILS+1));
  fi
}

run uts-typecheck bash -c "cd $R/services/uts && pnpm typecheck"
run can-typecheck bash -c "cd $R/services/cloud-agent-next && ../../node_modules/.bin/tsgo --noEmit -p tsconfig.json"
run uts-contracts-typecheck bash -c "cd $R/packages/uts-contracts && pnpm typecheck"
run sts-contracts-typecheck bash -c "cd $R/packages/sts-contracts && pnpm typecheck"
run web-typecheck bash -c "cd $R/apps/web && pnpm typecheck"
run uts-repo-tests bash -c "cd $R/services/uts && pnpm test:repo"
run can-tests bash -c "cd $R/services/cloud-agent-next && ./node_modules/.bin/vitest run src/session/bot-session-runtime.test.ts src/server.test.ts"
run sts-policy-tests bash -c "cd $R/services/sts && ./node_modules/.bin/vitest run test/worker/policy.test.ts"

cat > "$R/apps/web/jest.nodb.tmp.config.ts" <<'EOF'
/** @jest-config-loader esbuild-register */
import base from './jest.config.ts';
export default { ...base, setupFilesAfterEnv: [] };
EOF
run web-unit-tests bash -c "cd $R/apps/web && NODE_ENV=test ./node_modules/.bin/jest --config jest.nodb.tmp.config.ts src/lib/cloud-agent-next/run-session.test.ts src/lib/cloud-agent-next/websocket-manager.test.ts --runInBand"
rm -f "$R/apps/web/jest.nodb.tmp.config.ts"

run uts-db-tests bash -c "cd $R/services/uts && pnpm db:up && pnpm test:postgres -- test/db/runtime-delegations.test.ts test/db/privileges.test.ts; status=\$?; pnpm db:down; exit \$status"

run lint bash -c "cd $R && pnpm -w exec oxlint --config .oxlintrc.json apps/web/src/lib/cloud-agent-next services/cloud-agent-next/src services/uts/src services/uts/test/db"
run format bash -c "cd $R && pnpm -w exec oxfmt --list-different apps/web/src/lib/cloud-agent-next services/cloud-agent-next/src services/uts/src services/uts/test/db"
echo "FAILS=$FAILS"
