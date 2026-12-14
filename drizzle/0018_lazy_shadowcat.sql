CREATE TABLE `office_message_intents` (
	`call_id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`intent_key` text NOT NULL,
	`line_id` text NOT NULL,
	`line_revision` integer NOT NULL,
	`snapshot_hash` text NOT NULL,
	`workflow_id` text NOT NULL,
	`workflow_epoch` text NOT NULL,
	`identity_epoch` text NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `office_message_intents_org_key_idx` ON `office_message_intents` (`org_id`,`intent_key`);