CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_key_hash_idx` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE TABLE `call_leases` (
	`call_id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`expires_at` integer NOT NULL,
	`acquired_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `call_turns` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`call_id` text NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`lang` text,
	`interrupted` integer DEFAULT false NOT NULL,
	`tool_name` text,
	`tool_input` text,
	`tool_output` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "call_turns_role_check" CHECK("call_turns"."role" in ('caller', 'agent', 'system', 'tool'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `call_turns_call_seq_idx` ON `call_turns` (`call_id`,`seq`);--> statement-breakpoint
CREATE TABLE `calls` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`unit_id` text,
	`resident_id` text,
	`recognized_resident_id` text,
	`recognition_rejected` integer DEFAULT false NOT NULL,
	`twilio_call_sid` text,
	`provider` text DEFAULT 'twilio' NOT NULL,
	`provider_call_id` text NOT NULL,
	`channel` text DEFAULT 'voice' NOT NULL,
	`sms_number_id` text,
	`from_number` text,
	`to_number` text,
	`direction` text DEFAULT 'inbound' NOT NULL,
	`status` text DEFAULT 'in_progress' NOT NULL,
	`triage_status` text DEFAULT 'pending' NOT NULL,
	`triage_attempts` integer DEFAULT 0 NOT NULL,
	`triage_next_attempt_at` integer,
	`triage_error` text,
	`started_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`last_activity_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`ended_at` integer,
	`duration_seconds` integer,
	`recording_sid` text,
	`recording_url` text,
	`handoff_reason` text,
	`handoff_data` text,
	`pending_emergency_callback` integer DEFAULT false NOT NULL,
	`generation_lease_id` text,
	`generation_lease_expires_at` integer,
	`summary` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resident_id`) REFERENCES `residents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`recognized_resident_id`) REFERENCES `residents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`sms_number_id`) REFERENCES `sms_numbers`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "calls_provider_id_nonempty" CHECK(length(trim("calls"."provider_call_id")) > 0),
	CONSTRAINT "calls_provider_identity" CHECK(("calls"."provider" = 'twilio' AND "calls"."twilio_call_sid" IS NOT NULL AND "calls"."provider_call_id" = "calls"."twilio_call_sid") OR ("calls"."provider" <> 'twilio' AND "calls"."twilio_call_sid" IS NULL)),
	CONSTRAINT "calls_number_identity" CHECK(("calls"."channel" = 'web_chat' AND "calls"."from_number" IS NULL AND "calls"."to_number" IS NULL) OR ("calls"."channel" <> 'web_chat' AND "calls"."from_number" IS NOT NULL AND "calls"."to_number" IS NOT NULL)),
	CONSTRAINT "calls_provider_check" CHECK("calls"."provider" in ('twilio', 'retell', 'telnyx', 'web')),
	CONSTRAINT "calls_channel_check" CHECK("calls"."channel" in ('voice', 'sms', 'web_chat')),
	CONSTRAINT "calls_direction_check" CHECK("calls"."direction" in ('inbound', 'outbound')),
	CONSTRAINT "calls_status_check" CHECK("calls"."status" in ('in_progress', 'completed', 'failed', 'busy', 'no_answer', 'canceled')),
	CONSTRAINT "calls_triage_status_check" CHECK("calls"."triage_status" in ('pending', 'running', 'completed', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calls_twilio_call_sid_idx` ON `calls` (`twilio_call_sid`);--> statement-breakpoint
CREATE UNIQUE INDEX `calls_provider_call_id_idx` ON `calls` (`provider`,`provider_call_id`);--> statement-breakpoint
CREATE INDEX `calls_org_started_idx` ON `calls` (`org_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `calls_org_created_idx` ON `calls` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `calls_triage_pending_idx` ON `calls` (`triage_status`,`triage_next_attempt_at`);--> statement-breakpoint
CREATE INDEX `calls_text_idle_idx` ON `calls` (`channel`,`status`,`last_activity_at`);--> statement-breakpoint
CREATE INDEX `calls_usage_idx` ON `calls` (`updated_at`,`id`) WHERE "calls"."status" <> 'in_progress' AND "calls"."ended_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `calls_sms_open_idx` ON `calls` (`sms_number_id`,`from_number`) WHERE "calls"."channel" = 'sms' AND "calls"."status" = 'in_progress';--> statement-breakpoint
CREATE TABLE `channel_messages` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`local_id` text NOT NULL,
	`call_id` text NOT NULL,
	`org_id` text NOT NULL,
	`provider` text NOT NULL,
	`provider_message_id` text,
	`direction` text NOT NULL,
	`from_number` text,
	`to_number` text,
	`body` text,
	`media` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`error_code` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "channel_messages_provider_check" CHECK("channel_messages"."provider" in ('twilio', 'retell', 'telnyx', 'web'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_messages_local_id_idx` ON `channel_messages` (`local_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `channel_messages_provider_id_idx` ON `channel_messages` (`provider`,`provider_message_id`) WHERE "channel_messages"."provider_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `channel_messages_call_idx` ON `channel_messages` (`call_id`);--> statement-breakpoint
CREATE TABLE `document_chunks` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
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
CREATE INDEX `document_chunks_org_property_idx` ON `document_chunks` (`org_id`,`property_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `document_chunks_document_ord_idx` ON `document_chunks` (`document_id`,`ord`);--> statement-breakpoint
CREATE TABLE `documents` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text,
	`title` text NOT NULL,
	`kind` text DEFAULT 'other' NOT NULL,
	`content` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "documents_kind_check" CHECK("documents"."kind" in ('policy', 'lease', 'vendor_list', 'emergency_procedure', 'faq', 'other'))
);
--> statement-breakpoint
CREATE INDEX `documents_org_property_idx` ON `documents` (`org_id`,`property_id`);--> statement-breakpoint
CREATE INDEX `documents_org_created_idx` ON `documents` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `external_ids` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`entity` text NOT NULL,
	`local_id` text NOT NULL,
	`external_id` text NOT NULL,
	`content_hash` text NOT NULL,
	`last_seen_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`gone_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `pms_connections`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "external_ids_entity_check" CHECK("external_ids"."entity" in ('property', 'unit', 'resident', 'work_order'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `external_ids_remote_idx` ON `external_ids` (`connection_id`,`entity`,`external_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `external_ids_local_idx` ON `external_ids` (`connection_id`,`entity`,`local_id`);--> statement-breakpoint
CREATE INDEX `external_ids_local_lookup_idx` ON `external_ids` (`entity`,`local_id`);--> statement-breakpoint
CREATE TABLE `organizations` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`name` text NOT NULL,
	`caller_recognition` text DEFAULT 'off' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT "organizations_caller_recognition_check" CHECK("organizations"."caller_recognition" in ('off', 'greet_first_name'))
);
--> statement-breakpoint
CREATE TABLE `pms_connections` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`kind` text NOT NULL,
	`account_ref` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`sync_state` text DEFAULT '{}' NOT NULL,
	`sync_next_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`sync_lease_until` integer,
	`sync_lease_token` text,
	`sync_full_requested` integer DEFAULT true NOT NULL,
	`sync_attempts` integer DEFAULT 0 NOT NULL,
	`last_synced_at` integer,
	`last_full_sync_at` integer,
	`last_error` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "pms_connections_status_check" CHECK("pms_connections"."status" in ('active', 'auth_failed', 'paused', 'disconnected'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pms_connections_org_live_idx` ON `pms_connections` (`org_id`) WHERE "pms_connections"."status" <> 'disconnected';--> statement-breakpoint
CREATE INDEX `pms_connections_due_idx` ON `pms_connections` (`status`,`sync_next_at`);--> statement-breakpoint
CREATE INDEX `pms_connections_org_created_idx` ON `pms_connections` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `pms_credentials` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`key_id` text NOT NULL,
	`sealed` text NOT NULL,
	`hint` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `pms_connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pms_credentials_connection_idx` ON `pms_credentials` (`connection_id`);--> statement-breakpoint
CREATE TABLE `pms_sync_issues` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`entity` text NOT NULL,
	`external_id` text NOT NULL,
	`kind` text NOT NULL,
	`detail` text NOT NULL,
	`resolved_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`connection_id`) REFERENCES `pms_connections`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "pms_sync_issues_entity_check" CHECK("pms_sync_issues"."entity" in ('property', 'unit', 'resident', 'work_order'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pms_sync_issues_open_idx` ON `pms_sync_issues` (`connection_id`,`entity`,`external_id`,`kind`) WHERE "pms_sync_issues"."resolved_at" IS NULL;--> statement-breakpoint
CREATE TABLE `properties` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`name` text NOT NULL,
	`address` text NOT NULL,
	`phone_number` text,
	`timezone` text DEFAULT 'America/New_York' NOT NULL,
	`emergency_contact_phone` text,
	`notes` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `properties_phone_number_idx` ON `properties` (`phone_number`);--> statement-breakpoint
CREATE INDEX `properties_org_created_idx` ON `properties` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `resident_phones` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`resident_id` text NOT NULL,
	`e164` text NOT NULL,
	`type` text DEFAULT 'other' NOT NULL,
	`source` text NOT NULL,
	`recognition_suppressed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`resident_id`) REFERENCES `residents`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "resident_phones_type_check" CHECK("resident_phones"."type" in ('mobile', 'home', 'work', 'other')),
	CONSTRAINT "resident_phones_source_check" CHECK("resident_phones"."source" in ('primary', 'additional'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `resident_phones_resident_e164_idx` ON `resident_phones` (`resident_id`,`e164`);--> statement-breakpoint
CREATE INDEX `resident_phones_org_e164_idx` ON `resident_phones` (`org_id`,`e164`);--> statement-breakpoint
CREATE TABLE `residents` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`unit_id` text,
	`name` text NOT NULL,
	`first_name` text,
	`phone` text,
	`email` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `residents_org_phone_idx` ON `residents` (`org_id`,`phone`);--> statement-breakpoint
CREATE INDEX `residents_org_created_idx` ON `residents` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `sms_numbers` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`e164` text NOT NULL,
	`provider` text DEFAULT 'telnyx' NOT NULL,
	`messaging_profile_id` text,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sms_numbers_provider_check" CHECK("sms_numbers"."provider" in ('twilio', 'retell', 'telnyx', 'web'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_numbers_e164_idx` ON `sms_numbers` (`e164`);--> statement-breakpoint
CREATE INDEX `sms_numbers_org_property_idx` ON `sms_numbers` (`org_id`,`property_id`);--> statement-breakpoint
CREATE TABLE `sms_opt_outs` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`sms_number_id` text NOT NULL,
	`e164` text NOT NULL,
	`status` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`sms_number_id`) REFERENCES `sms_numbers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_opt_outs_number_e164_idx` ON `sms_opt_outs` (`sms_number_id`,`e164`);--> statement-breakpoint
CREATE TABLE `sms_suppressions` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`e164` text NOT NULL,
	`status` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_suppressions_org_number_idx` ON `sms_suppressions` (`org_id`,`e164`);--> statement-breakpoint
CREATE TABLE `triages` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`call_id` text,
	`property_id` text,
	`category` text NOT NULL,
	`urgency` text NOT NULL,
	`responsibility` text NOT NULL,
	`summary` text NOT NULL,
	`recommended_action` text NOT NULL,
	`requires_vendor` integer DEFAULT false NOT NULL,
	`vendor_trade` text,
	`citations` text DEFAULT '[]' NOT NULL,
	`confidence` real NOT NULL,
	`model` text NOT NULL,
	`raw` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "triages_category_check" CHECK("triages"."category" in ('plumbing', 'electrical', 'hvac', 'appliance', 'pest', 'structural', 'locks_access', 'safety', 'noise_neighbor', 'billing', 'other')),
	CONSTRAINT "triages_urgency_check" CHECK("triages"."urgency" in ('emergency', 'urgent', 'routine', 'informational')),
	CONSTRAINT "triages_responsibility_check" CHECK("triages"."responsibility" in ('landlord', 'tenant', 'unclear'))
);
--> statement-breakpoint
CREATE INDEX `triages_org_created_idx` ON `triages` (`org_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `units` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`property_id` text NOT NULL,
	`label` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `units_property_label_idx` ON `units` (`property_id`,`label`);--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`endpoint_id` text NOT NULL,
	`org_id` text NOT NULL,
	`event_type` text NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`last_error` text,
	`last_status_code` integer,
	`delivered_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`endpoint_id`) REFERENCES `webhook_endpoints`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "webhook_deliveries_status_check" CHECK("webhook_deliveries"."status" in ('pending', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `webhook_deliveries_due_idx` ON `webhook_deliveries` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `webhook_deliveries_org_created_idx` ON `webhook_deliveries` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `webhook_endpoints` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`url` text NOT NULL,
	`secret` text NOT NULL,
	`events` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `webhook_endpoints_org_created_idx` ON `webhook_endpoints` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `widget_keys` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`allowed_origins` text DEFAULT '[]' NOT NULL,
	`branding` text DEFAULT '{}' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `widget_keys_key_hash_idx` ON `widget_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `widget_keys_org_property_idx` ON `widget_keys` (`org_id`,`property_id`);--> statement-breakpoint
CREATE TABLE `widget_sessions` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`call_id` text NOT NULL,
	`key_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`origin` text NOT NULL,
	`expires_at` integer NOT NULL,
	`last_seen_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`key_id`) REFERENCES `widget_keys`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `widget_sessions_token_hash_idx` ON `widget_sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `widget_sessions_call_idx` ON `widget_sessions` (`call_id`);--> statement-breakpoint
CREATE TABLE `work_order_notes` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`work_order_id` text NOT NULL,
	`call_id` text,
	`body` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`work_order_id`) REFERENCES `work_orders`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `work_order_notes_work_order_idx` ON `work_order_notes` (`work_order_id`);--> statement-breakpoint
CREATE INDEX `work_order_notes_call_idx` ON `work_order_notes` (`call_id`);--> statement-breakpoint
CREATE TABLE `work_orders` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`org_id` text NOT NULL,
	`property_id` text NOT NULL,
	`unit_id` text,
	`resident_id` text,
	`call_id` text,
	`triage_id` text,
	`status` text DEFAULT 'open' NOT NULL,
	`priority` text DEFAULT 'routine' NOT NULL,
	`category` text DEFAULT 'other' NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`external_ref` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`unit_id`) REFERENCES `units`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resident_id`) REFERENCES `residents`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`call_id`) REFERENCES `calls`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`triage_id`) REFERENCES `triages`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "work_orders_status_check" CHECK("work_orders"."status" in ('open', 'assigned', 'in_progress', 'resolved', 'canceled')),
	CONSTRAINT "work_orders_priority_check" CHECK("work_orders"."priority" in ('emergency', 'urgent', 'routine', 'informational')),
	CONSTRAINT "work_orders_category_check" CHECK("work_orders"."category" in ('plumbing', 'electrical', 'hvac', 'appliance', 'pest', 'structural', 'locks_access', 'safety', 'noise_neighbor', 'billing', 'other'))
);
--> statement-breakpoint
CREATE INDEX `work_orders_org_status_idx` ON `work_orders` (`org_id`,`status`);--> statement-breakpoint
CREATE INDEX `work_orders_org_created_idx` ON `work_orders` (`org_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `work_orders_call_idx` ON `work_orders` (`call_id`);

--> statement-breakpoint
CREATE TRIGGER `residents_phone_sync_insert` AFTER INSERT ON `residents`
WHEN NEW.`phone` IS NOT NULL
BEGIN
  INSERT INTO `resident_phones` (`org_id`, `resident_id`, `e164`, `source`)
  VALUES (NEW.`org_id`, NEW.`id`, NEW.`phone`, 'primary')
  ON CONFLICT (`resident_id`, `e164`) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER `residents_phone_sync_update` AFTER UPDATE OF `phone` ON `residents`
WHEN NEW.`phone` IS NOT OLD.`phone` AND NEW.`phone` IS NOT NULL
BEGIN
  DELETE FROM `resident_phones` WHERE `resident_id` = NEW.`id` AND `source` = 'primary';
  INSERT INTO `resident_phones` (`org_id`, `resident_id`, `e164`, `source`)
  VALUES (NEW.`org_id`, NEW.`id`, NEW.`phone`, 'primary')
  ON CONFLICT (`resident_id`, `e164`) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER `residents_phone_sync_clear` AFTER UPDATE OF `phone` ON `residents`
WHEN NEW.`phone` IS NOT OLD.`phone` AND NEW.`phone` IS NULL
BEGIN
  DELETE FROM `resident_phones` WHERE `resident_id` = NEW.`id` AND `source` = 'primary';
END;
