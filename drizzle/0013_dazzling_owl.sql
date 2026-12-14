CREATE TABLE `sms_inbound_ids` (
	`provider` text NOT NULL,
	`provider_message_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_inbound_ids_provider_id_idx` ON `sms_inbound_ids` (`provider`,`provider_message_id`);
--> statement-breakpoint
INSERT OR IGNORE INTO `sms_inbound_ids` (`provider`, `provider_message_id`)
SELECT `provider`, `provider_message_id` FROM `channel_messages`
WHERE `direction` = 'inbound' AND `provider_message_id` IS NOT NULL;
