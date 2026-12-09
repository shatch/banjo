ALTER TABLE "inbound_calls" ADD COLUMN "screened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_calls" ADD COLUMN "digested_at" timestamp with time zone;