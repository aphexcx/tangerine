CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text,
	`surface` text NOT NULL,
	`principal` text NOT NULL,
	`key_id` text,
	`operation_id` text NOT NULL,
	`risk` text NOT NULL,
	`target_ids` text,
	`outcome` text NOT NULL,
	`status_code` integer,
	`error_code` text,
	`idempotency_key` text,
	`approval_id` text,
	`request_id` text,
	`ip` text,
	`detail` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `audit_log_org_created_idx` ON `audit_log` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `audit_log_operation_idx` ON `audit_log` (`operation_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `audit_log_principal_idx` ON `audit_log` (`principal`,`created_at`);--> statement-breakpoint
CREATE TABLE `idempotency_keys` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`key` text NOT NULL,
	`operation_id` text NOT NULL,
	`key_id` text,
	`request_hash` text NOT NULL,
	`status_code` integer NOT NULL,
	`response` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idempotency_keys_org_key_idx` ON `idempotency_keys` (`org_id`,`key`);--> statement-breakpoint
ALTER TABLE `api_keys` ADD `scopes` text DEFAULT '["read","write"]' NOT NULL;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `property_ids` text;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `expires_at` integer;--> statement-breakpoint
ALTER TABLE `api_keys` ADD `last_used_at` integer;
--> statement-breakpoint
-- Keys minted before scopes existed keep exactly the power they already had. New keys get the
-- column default (`read`, `write`); `admin` is opt-in.
UPDATE `api_keys` SET `scopes` = '["read","write","admin"]' WHERE `scopes` = '["read","write"]';
