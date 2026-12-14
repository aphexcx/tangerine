ALTER TABLE `external_ids` ADD `seen_pass` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pms_connections` ADD `sync_pass` integer DEFAULT 0 NOT NULL;