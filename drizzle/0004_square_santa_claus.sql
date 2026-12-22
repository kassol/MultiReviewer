ALTER TABLE "finding" ADD COLUMN "assignee" text;--> statement-breakpoint
ALTER TABLE "finding" ADD COLUMN "assigned_by" text;--> statement-breakpoint
ALTER TABLE "finding" ADD COLUMN "assigned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "review_run" ADD COLUMN "pending_publish_json" jsonb;