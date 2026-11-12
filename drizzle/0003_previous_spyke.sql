CREATE TABLE "agent_session_file" (
	"session_id" integer NOT NULL,
	"file_id" text NOT NULL,
	"name" text NOT NULL,
	"path" text NOT NULL,
	"bytes" integer NOT NULL,
	"lines" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_session_file_session_id_file_id_pk" PRIMARY KEY("session_id","file_id")
);
--> statement-breakpoint
ALTER TABLE "agent_session_pending_message" ADD COLUMN "files" jsonb;--> statement-breakpoint
ALTER TABLE "agent_session_file" ADD CONSTRAINT "agent_session_file_session_id_agent_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_session"("id") ON DELETE no action ON UPDATE no action;