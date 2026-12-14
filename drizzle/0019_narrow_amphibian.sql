CREATE TABLE `call_emergency_intents` (
	`call_id` text PRIMARY KEY NOT NULL,
	`emergency_type` text NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `call_initializations` (
	`call_id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `call_session_anchors` (
	`call_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `call_workflow_lookup_failures` (
	`call_id` text NOT NULL,
	`attempt` integer NOT NULL,
	PRIMARY KEY(`call_id`, `attempt`),
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "call_workflow_lookup_failure_attempt_check" CHECK("call_workflow_lookup_failures"."attempt" in (1, 2))
);
--> statement-breakpoint
CREATE TABLE `call_workflows` (
	`call_id` text PRIMARY KEY NOT NULL,
	`workflow_id` text NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TRIGGER `calls_snapshot_epoch_fence` AFTER UPDATE OF `session_config_snapshot` ON `calls`
WHEN OLD.`session_config_snapshot` IS NOT NEW.`session_config_snapshot`
  AND EXISTS (SELECT 1 FROM `call_session_anchors` WHERE `call_id` = NEW.`id`)
BEGIN
  UPDATE `calls` SET `identity_epoch` = lower(hex(randomblob(16))) WHERE `id` = NEW.`id`;
END;
