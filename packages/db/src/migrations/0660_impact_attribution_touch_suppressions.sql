CREATE TABLE "impact_attribution_touch_suppressions" (
	"user_id" text NOT NULL,
	"product" text DEFAULT 'kiloclaw' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "impact_attribution_touch_suppressions_user_id_product_pk" PRIMARY KEY("user_id","product"),
	CONSTRAINT "impact_attribution_touch_suppressions_product_check" CHECK ("impact_attribution_touch_suppressions"."product" IN ('kiloclaw', 'kilo_pass'))
);
--> statement-breakpoint
ALTER TABLE "impact_attribution_touch_suppressions" ADD CONSTRAINT "impact_attribution_touch_suppressions_user_id_kilocode_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE cascade ON UPDATE cascade;
