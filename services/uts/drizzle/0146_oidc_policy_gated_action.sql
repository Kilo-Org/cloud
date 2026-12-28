SET LOCAL ROLE uts_owner;
--> statement-breakpoint
ALTER TYPE "uts"."gated_action" ADD VALUE 'oidc_policy_create';
--> statement-breakpoint
RESET ROLE;
