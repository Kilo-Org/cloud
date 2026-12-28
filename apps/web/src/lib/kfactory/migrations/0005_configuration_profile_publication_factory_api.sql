CREATE TYPE "factory"."profile_binding_status" AS ENUM('pending_create', 'connected');--> statement-breakpoint
CREATE TYPE "factory"."profile_managed_item_kind" AS ENUM('instruction', 'skill');--> statement-breakpoint
CREATE TYPE "factory"."profile_publication_status" AS ENUM('pending', 'confirmed', 'partial');--> statement-breakpoint
CREATE TABLE "factory"."configuration_profile_bindings" (
	"configuration_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"profile_id" uuid NOT NULL,
	"status" "factory"."profile_binding_status" NOT NULL,
	"pending_profile_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_configuration_profile_bindings_profile_unique" UNIQUE("profile_id"),
	CONSTRAINT "factory_profile_binding_owner" CHECK (length("factory"."configuration_profile_bindings"."owner_id") > 0),
	CONSTRAINT "factory_profile_binding_pending" CHECK (("factory"."configuration_profile_bindings"."status" = 'pending_create' and "factory"."configuration_profile_bindings"."pending_profile_name" is not null and length("factory"."configuration_profile_bindings"."pending_profile_name") between 1 and 100) or ("factory"."configuration_profile_bindings"."status" = 'connected' and "factory"."configuration_profile_bindings"."pending_profile_name" is null))
);
--> statement-breakpoint
CREATE TABLE "factory"."configuration_profile_managed_items" (
	"configuration_id" uuid NOT NULL,
	"kind" "factory"."profile_managed_item_kind" NOT NULL,
	"name" text NOT NULL,
	"cloud_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "configuration_profile_managed_items_configuration_id_kind_name_pk" PRIMARY KEY("configuration_id","kind","name"),
	CONSTRAINT "factory_configuration_profile_managed_cloud_unique" UNIQUE("kind","cloud_id"),
	CONSTRAINT "factory_profile_managed_item_name" CHECK (length("factory"."configuration_profile_managed_items"."name") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "factory"."configuration_profile_publications" (
	"configuration_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"revision_id" uuid NOT NULL,
	"status" "factory"."profile_publication_status" NOT NULL,
	"confirmed_revision_id" uuid,
	"last_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_profile_publication_owner" CHECK (length("factory"."configuration_profile_publications"."owner_id") > 0),
	CONSTRAINT "factory_profile_publication_confirmed_pair" CHECK (("factory"."configuration_profile_publications"."confirmed_revision_id" is null) = ("factory"."configuration_profile_publications"."confirmed_at" is null)),
	CONSTRAINT "factory_profile_publication_confirmed_status" CHECK ("factory"."configuration_profile_publications"."status" <> 'confirmed' or "factory"."configuration_profile_publications"."confirmed_revision_id" is not distinct from "factory"."configuration_profile_publications"."revision_id")
);
--> statement-breakpoint
ALTER TABLE "factory"."configuration_profile_bindings" ADD CONSTRAINT "configuration_profile_bindings_configuration_id_configurations_id_fk" FOREIGN KEY ("configuration_id") REFERENCES "factory"."configurations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."configuration_profile_managed_items" ADD CONSTRAINT "configuration_profile_managed_items_configuration_id_configuration_profile_bindings_configuration_id_fk" FOREIGN KEY ("configuration_id") REFERENCES "factory"."configuration_profile_bindings"("configuration_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."configuration_profile_publications" ADD CONSTRAINT "configuration_profile_publications_configuration_id_configuration_profile_bindings_configuration_id_fk" FOREIGN KEY ("configuration_id") REFERENCES "factory"."configuration_profile_bindings"("configuration_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."configuration_profile_publications" ADD CONSTRAINT "configuration_profile_publications_revision_id_configuration_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "factory"."configuration_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory"."configuration_profile_publications" ADD CONSTRAINT "configuration_profile_publications_confirmed_revision_id_configuration_revisions_id_fk" FOREIGN KEY ("confirmed_revision_id") REFERENCES "factory"."configuration_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "factory_configuration_profile_publications_revision_idx" ON "factory"."configuration_profile_publications" USING btree ("revision_id");