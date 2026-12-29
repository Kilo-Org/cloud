select(length == 1) | .[0]
| select(.kind == "held" and (.sha | test("\\A[0-9a-f]{40}\\z")))
| .reason
| select(. == "deploy-gate-hold" or . == "verdict-pending" or
         . == "newer-or-equal-main-run-is-red" or . == "no-new-admitted-commit" or
         . == "no-admitted-sha-on-main-first-parent-chain")
