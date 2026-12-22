ALTER TABLE `service_key` ADD `previous_key_hash` text;--> statement-breakpoint
ALTER TABLE `service_key` ADD `previous_expires_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `service_key_previous_key_hash_unique` ON `service_key` (`previous_key_hash`);