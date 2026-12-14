CREATE TABLE `office_messages` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`call_id` text,
	`conversation_id` text,
	`idempotency_key` text NOT NULL,
	`line_id` text NOT NULL,
	`line_revision` integer NOT NULL,
	`workflow_id` text NOT NULL,
	`kind` text NOT NULL,
	`caller_stated_name` text,
	`caller_stated_callback` text,
	`details` text NOT NULL,
	`body` text NOT NULL,
	`identity_status` text NOT NULL,
	`resident_id` text,
	`unit_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`conversation_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resident_id`) REFERENCES `residents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "office_messages_identity_status_check" CHECK("office_messages"."identity_status" in ('verified', 'unverified')),
	CONSTRAINT "office_messages_unverified_refs_check" CHECK("office_messages"."identity_status" = 'verified' or ("office_messages"."resident_id" is null and "office_messages"."unit_id" is null)),
	CONSTRAINT "office_messages_source_check" CHECK(not ("office_messages"."call_id" is not null and "office_messages"."conversation_id" is not null)),
	CONSTRAINT "office_messages_revision_check" CHECK("office_messages"."line_revision" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `office_messages_org_intent_idx` ON `office_messages` (`org_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `office_messages_org_property_created_idx` ON `office_messages` (`org_id`,`property_id`,`created_at`,`id`);