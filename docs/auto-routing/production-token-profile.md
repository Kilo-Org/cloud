# Production Token Profile

`ProductionTokenProfile` is the per-request token profile in
`packages/auto-routing-contracts/src/production-token-profile.ts`
(`ProductionTokenProfileSchema`).

- `uncachedInputTokens` and `cachedInputTokens` are nonnegative per-request mean
  token counts. Fractional values are intentional.
- The two fields are disjoint; total input tokens are their sum.
