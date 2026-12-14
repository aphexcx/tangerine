CREATE TABLE `resident_import_rows` (
	`org_id` text NOT NULL,
	`import_id` text NOT NULL,
	`row_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`status` text NOT NULL,
	`resident_id` text,
	`error` text,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `resident_import_rows_key_idx` ON `resident_import_rows` (`org_id`,`import_id`,`row_key`);