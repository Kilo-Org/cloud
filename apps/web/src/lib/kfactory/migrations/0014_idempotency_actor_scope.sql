ALTER TABLE "factory"."idempotency_records" ADD COLUMN "actor_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "factory"."idempotency_records" DROP CONSTRAINT "idempotency_records_owner_id_scope_key_pk";--> statement-breakpoint
ALTER TABLE "factory"."idempotency_records" ADD CONSTRAINT "idempotency_records_owner_id_actor_id_scope_key_pk" PRIMARY KEY("owner_id","actor_id","scope","key");
