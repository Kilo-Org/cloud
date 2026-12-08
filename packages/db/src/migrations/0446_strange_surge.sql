ALTER TABLE "device_auth_requests" ALTER COLUMN "code" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_invitations" ALTER COLUMN "token" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_invitations" ADD COLUMN "token_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_organization_invitations_token_hash" ON "organization_invitations" USING btree ("token_hash") WHERE "organization_invitations"."token_hash" IS NOT NULL;