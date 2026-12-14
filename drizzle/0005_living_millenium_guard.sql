ALTER TABLE `organizations` ADD `recording_disclosure_enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `organizations` ADD `recording_disclosure_text` text;