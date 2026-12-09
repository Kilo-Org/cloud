CREATE TABLE "web_session_signout_attempts" (
	"kilo_user_id" text NOT NULL,
	"attempt_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_session_signout_attempts_kilo_user_id_attempt_key_pk" PRIMARY KEY("kilo_user_id","attempt_key")
);
