CREATE SCHEMA "factory";
--> statement-breakpoint
CREATE TYPE "factory"."role" AS ENUM('factory_user');--> statement-breakpoint
CREATE TYPE "factory"."instruction_state" AS ENUM('pending', 'ready', 'abandoned');--> statement-breakpoint
CREATE TABLE "factory"."attempt_instructions" (
	"attempt_id" text PRIMARY KEY NOT NULL,
	"version_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."access_grants" (
	"user_id" text PRIMARY KEY NOT NULL,
	"role" "factory"."role" DEFAULT 'factory_user' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory"."journal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"outcome" text NOT NULL,
	"plan_id" text
);
--> statement-breakpoint
CREATE TABLE "factory"."instruction_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"object_key" text NOT NULL,
	"state" "factory"."instruction_state" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instruction_versions_object_key_unique" UNIQUE("object_key"),
	CONSTRAINT "factory_instruction_key" CHECK ("factory"."instruction_versions"."object_key" = 'instructions/' || "factory"."instruction_versions"."id"::text)
);
--> statement-breakpoint
ALTER TABLE "factory"."attempt_instructions" ADD CONSTRAINT "attempt_instructions_version_id_instruction_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "factory"."instruction_versions"("id") ON DELETE no action ON UPDATE no action;