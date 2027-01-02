CREATE TABLE "agent_session_log" (
	"session_id" integer NOT NULL,
	"seq" integer NOT NULL,
	"data" text NOT NULL,
	"entry_seq" integer NOT NULL,
	CONSTRAINT "agent_session_log_session_id_seq_pk" PRIMARY KEY("session_id","seq")
);
--> statement-breakpoint
ALTER TABLE "agent_session_log" ADD CONSTRAINT "agent_session_log_session_id_agent_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_session"("id") ON DELETE cascade ON UPDATE no action;