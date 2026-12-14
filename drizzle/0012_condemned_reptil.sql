CREATE TABLE `managed_write_nonces` (
	`jti` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `resident_import_rows` ADD `property_id` text;--> statement-breakpoint
ALTER TABLE `work_order_notes` ADD `operator_created` integer DEFAULT false NOT NULL;