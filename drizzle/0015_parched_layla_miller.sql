ALTER TABLE `calls` ADD `lookup_attempts` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `calls` SET `lookup_attempts` = min(2, (SELECT count(*) FROM `call_turns` WHERE `call_turns`.`call_id` = `calls`.`id` AND `call_turns`.`tool_name` = 'lookup_resident'));
