CREATE TABLE `notification_contacts` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`phone` text,
	`kinds` text NOT NULL,
	`digest` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `notification_contacts_org_property_idx` ON `notification_contacts` (`org_id`,`property_id`);--> statement-breakpoint
CREATE TABLE `notification_cursors` (
	`org_id` text PRIMARY KEY NOT NULL,
	`seq` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `notification_cursors` (`org_id`, `seq`)
SELECT `organizations`.`id`, coalesce(max(`events`.`seq`), 0)
FROM `organizations` LEFT JOIN `events` ON `events`.`org_id` = `organizations`.`id`
GROUP BY `organizations`.`id`;
--> statement-breakpoint
CREATE TABLE `notification_deliveries` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`source_key` text NOT NULL,
	`contact_id` text NOT NULL,
	`channel` text DEFAULT 'email' NOT NULL,
	`transport` text,
	`recipient` text NOT NULL,
	`kind` text NOT NULL,
	`subject` text NOT NULL,
	`text` text NOT NULL,
	`html` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`next_attempt_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notification_delivery_source_contact_channel_idx` ON `notification_deliveries` (`org_id`,`source_key`,`contact_id`,`channel`);--> statement-breakpoint
CREATE INDEX `notification_delivery_due_idx` ON `notification_deliveries` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `notification_delivery_property_created_idx` ON `notification_deliveries` (`org_id`,`property_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `notification_digest_activation` (
	`property_id` text PRIMARY KEY NOT NULL,
	`activated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `notification_digest_activation` (`property_id`)
SELECT `id` FROM `properties`;
--> statement-breakpoint
CREATE TABLE `notification_digest_runs` (
	`property_id` text NOT NULL,
	`local_date` text NOT NULL,
	PRIMARY KEY(`property_id`, `local_date`),
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `notification_event_projections` (
	`event_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `notification_settings` (
	`property_id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`digest_enabled` integer DEFAULT true NOT NULL,
	`digest_hour` integer DEFAULT 8 NOT NULL,
	`skip_empty` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notification_digest_hour_check" CHECK("notification_settings"."digest_hour" between 0 and 23)
);

--> statement-breakpoint
ALTER TABLE `notification_deliveries` ADD `property_name` text;