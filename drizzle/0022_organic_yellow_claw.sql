CREATE TABLE `lead_capture_receipts` (
	`call_id` text NOT NULL,
	`digest` text NOT NULL,
	`lead_id` text NOT NULL,
	PRIMARY KEY(`call_id`, `digest`),
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `lead_events` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`lead_id` text NOT NULL,
	`kind` text NOT NULL,
	`call_id` text,
	`body` text,
	`status` text,
	`summary_pending` integer DEFAULT false NOT NULL,
	`summary_retry_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `lead_events_lead_created_idx` ON `lead_events` (`lead_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `lead_events_call_idx` ON `lead_events` (`lead_id`,`call_id`);--> statement-breakpoint
CREATE TABLE `leads` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`name` text NOT NULL,
	`phone` text NOT NULL,
	`email` text,
	`move_in_date` text,
	`bedrooms` real,
	`budget` integer,
	`pets` text,
	`lease_length` text,
	`source` text,
	`questions` text DEFAULT '[]' NOT NULL,
	`notes` text,
	`consent` integer,
	`consent_wording` text,
	`consent_at` integer,
	`summary` text,
	`next_step` text,
	`created_call_id` text,
	`status` text DEFAULT 'new' NOT NULL,
	`lost_reason` text,
	`last_activity_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "leads_status_check" CHECK("leads"."status" in ('new', 'contacted', 'tour_booked', 'applied', 'leased', 'lost')),
	CONSTRAINT "leads_lost_reason_check" CHECK(("leads"."status" = 'lost' and "leads"."lost_reason" is not null and length(trim("leads"."lost_reason")) > 0) or ("leads"."status" != 'lost' and "leads"."lost_reason" is null))
);
--> statement-breakpoint
CREATE INDEX `leads_org_property_activity_idx` ON `leads` (`org_id`,`property_id`,`last_activity_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `leads_open_phone_idx` ON `leads` (`org_id`,`property_id`,`phone`) WHERE "leads"."status" not in ('leased', 'lost');