ALTER TABLE `calls` ADD `pms_identity_stamp` text;--> statement-breakpoint
ALTER TABLE `pms_connections` ADD `identity_generation` integer DEFAULT 0 NOT NULL;