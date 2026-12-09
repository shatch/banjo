CREATE TYPE "public"."inbound_screen_result" AS ENUM('message', 'unwanted');--> statement-breakpoint
ALTER TABLE "inbound_calls" ADD COLUMN "screen_result" "inbound_screen_result";