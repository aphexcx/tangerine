CREATE INDEX `triages_org_call_idx` ON `triages` (`org_id`,`call_id`);--> statement-breakpoint
CREATE INDEX `work_order_notes_org_order_created_idx` ON `work_order_notes` (`org_id`,`work_order_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `work_orders_org_emergency_idx` ON `work_orders` (`org_id`,case when priority = 'emergency' then 0 when status in ('open', 'assigned', 'in_progress') then 1 else 2 end,`created_at` desc,`id` desc);
