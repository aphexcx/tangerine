CREATE TABLE `call_model_requests` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`call_id` text NOT NULL,
	`response_id` integer,
	`iteration` integer,
	`purpose` text NOT NULL,
	`race_id` text,
	`used` integer NOT NULL,
	`model` text NOT NULL,
	`workflow_id` text,
	`started_at` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`first_event_ms` integer,
	`first_text_ms` integer,
	`end_ms` integer NOT NULL,
	`outcome` text NOT NULL,
	`stop_reason` text,
	`retries` integer,
	`spoken_chars` integer,
	`input_tokens` integer,
	`output_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`usage_status` text NOT NULL,
	`provider_request_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "call_model_requests_purpose_check" CHECK("call_model_requests"."purpose" in ('answer', 'speculative', 'opening_router', 'emergency_check')),
	CONSTRAINT "call_model_requests_outcome_check" CHECK("call_model_requests"."outcome" in ('ok', 'error', 'aborted', 'discarded')),
	CONSTRAINT "call_model_requests_usage_status_check" CHECK("call_model_requests"."usage_status" in ('complete', 'partial', 'absent'))
);
--> statement-breakpoint
CREATE INDEX `call_model_requests_call_started_idx` ON `call_model_requests` (`call_id`,`started_at`);--> statement-breakpoint
ALTER TABLE `call_turns` ADD `duration_ms` integer;--> statement-breakpoint
CREATE INDEX `call_turns_timed_idx` ON `call_turns` (`call_id`) WHERE "call_turns"."duration_ms" IS NOT NULL;