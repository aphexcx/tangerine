CREATE TABLE `service_generations` (
	`org_id` text PRIMARY KEY NOT NULL,
	`generation` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "service_generations_positive" CHECK("service_generations"."generation" > 0)
);
--> statement-breakpoint
CREATE TABLE `service_issuances` (
	`operation_id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`generation` integer NOT NULL,
	`scopes` text NOT NULL,
	`key_id` text,
	`key_hash` text,
	`receipt_dir` text NOT NULL,
	`cleaned` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE no action
);
