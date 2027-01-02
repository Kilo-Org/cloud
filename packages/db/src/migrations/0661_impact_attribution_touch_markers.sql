CREATE TABLE "impact_attribution_touch_markers" (
	"user_id" text NOT NULL,
	"product" text DEFAULT 'kiloclaw' NOT NULL,
	"first_touched_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "impact_attribution_touch_markers_user_id_product_pk" PRIMARY KEY("user_id","product")
);
--> statement-breakpoint
ALTER TABLE "impact_attribution_touch_markers" ADD CONSTRAINT "impact_attribution_touch_markers_user_id_kilocode_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "IDX_impact_attribution_touch_markers_product_user_id" ON "impact_attribution_touch_markers" USING btree ("product","user_id");--> statement-breakpoint
ALTER TABLE "impact_attribution_touch_markers" ADD CONSTRAINT "impact_attribution_touch_markers_product_check" CHECK ("impact_attribution_touch_markers"."product" IN ('kiloclaw', 'kilo_pass'));
