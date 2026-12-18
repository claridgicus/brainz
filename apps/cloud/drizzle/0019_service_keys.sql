CREATE TABLE `service_key` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`key_hash` text NOT NULL,
	`key_prefix` text NOT NULL,
	`scopes_json` text NOT NULL,
	`vault_prefix` text,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `service_key_key_hash_unique` ON `service_key` (`key_hash`);--> statement-breakpoint
CREATE INDEX `service_key_user_id` ON `service_key` (`user_id`);--> statement-breakpoint
CREATE TABLE `service_key_event` (
	`id` text PRIMARY KEY NOT NULL,
	`service_key_id` text NOT NULL,
	`action` text NOT NULL,
	`outcome` text NOT NULL,
	`status` integer,
	`vault_id` text,
	`api_key_id` text,
	`ip` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`service_key_id`) REFERENCES `service_key`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `service_key_event_key_created_at` ON `service_key_event` (`service_key_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `api_key` ADD `role` text DEFAULT 'editor' NOT NULL;--> statement-breakpoint
ALTER TABLE `api_key` ADD `minted_by` text;--> statement-breakpoint
ALTER TABLE `vault` ADD `provisioned_by` text;--> statement-breakpoint
ALTER TABLE `vault` ADD `metadata_json` text;--> statement-breakpoint
ALTER TABLE `vault` ADD `archived_at` integer;--> statement-breakpoint
CREATE INDEX `vault_owner_provisioned` ON `vault` (`owner_id`,`provisioned_by`);