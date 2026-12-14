CREATE TABLE `__new_document_chunks` (
	`chunk_no` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`document_id` text NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text,
	`ord` integer NOT NULL,
	`content` text NOT NULL,
	FOREIGN KEY (`document_id`) REFERENCES `documents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_document_chunks`("id", "document_id", "org_id", "property_id", "ord", "content") SELECT "id", "document_id", "org_id", "property_id", "ord", "content" FROM `document_chunks`;--> statement-breakpoint
DROP TABLE `document_chunks`;--> statement-breakpoint
ALTER TABLE `__new_document_chunks` RENAME TO `document_chunks`;--> statement-breakpoint
CREATE UNIQUE INDEX `document_chunks_id_unique` ON `document_chunks` (`id`);--> statement-breakpoint
CREATE INDEX `document_chunks_org_property_idx` ON `document_chunks` (`org_id`,`property_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `document_chunks_document_ord_idx` ON `document_chunks` (`document_id`,`ord`);

--> statement-breakpoint
-- The FTS index and its triggers are hand-written: drizzle-kit does not model virtual tables.
-- Any future migration that rebuilds `document_chunks` must recreate all three triggers and
-- re-run the 'rebuild' backfill; a rebuild that only copies rows leaves the index pointing at
-- stale rowids. `test/integration/migrate.test.ts` asserts the FTS table and its three
-- triggers exist and that `integrity-check` accepts the index.
-- Chunks must be deleted and re-inserted, never `INSERT OR REPLACE`d: REPLACE's implicit delete
-- does not fire the AFTER DELETE trigger, so the old rowid would stay in the index.
CREATE VIRTUAL TABLE `document_chunks_fts` USING fts5(
	`content`,
	content='document_chunks',
	content_rowid='chunk_no',
	tokenize='porter unicode61'
);--> statement-breakpoint
CREATE TRIGGER `document_chunks_fts_insert` AFTER INSERT ON `document_chunks`
BEGIN
	INSERT INTO `document_chunks_fts` (`rowid`, `content`) VALUES (new.`chunk_no`, new.`content`);
END;--> statement-breakpoint
CREATE TRIGGER `document_chunks_fts_delete` AFTER DELETE ON `document_chunks`
BEGIN
	INSERT INTO `document_chunks_fts` (`document_chunks_fts`, `rowid`, `content`)
	VALUES ('delete', old.`chunk_no`, old.`content`);
END;--> statement-breakpoint
CREATE TRIGGER `document_chunks_fts_update` AFTER UPDATE ON `document_chunks`
BEGIN
	INSERT INTO `document_chunks_fts` (`document_chunks_fts`, `rowid`, `content`)
	VALUES ('delete', old.`chunk_no`, old.`content`);
	INSERT INTO `document_chunks_fts` (`rowid`, `content`) VALUES (new.`chunk_no`, new.`content`);
END;--> statement-breakpoint
INSERT INTO `document_chunks_fts` (`document_chunks_fts`) VALUES ('rebuild');
