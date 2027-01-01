CREATE TABLE `device_code` (
	`device_code_hash` text PRIMARY KEY NOT NULL,
	`user_code_hash` text NOT NULL,
	`client_name` text NOT NULL,
	`ip` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`user_id` text,
	`interval_seconds` integer NOT NULL,
	`last_polled_at` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_code_user_code_hash_unique` ON `device_code` (`user_code_hash`);--> statement-breakpoint
CREATE INDEX `device_code_expires_at` ON `device_code` (`expires_at`);--> statement-breakpoint
CREATE INDEX `device_code_user_id` ON `device_code` (`user_id`);--> statement-breakpoint
CREATE TABLE `device_login_event` (
	`id` text PRIMARY KEY NOT NULL,
	`bucket` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `device_login_event_bucket_created_at` ON `device_login_event` (`bucket`,`created_at`);--> statement-breakpoint
CREATE INDEX `device_login_event_created_at` ON `device_login_event` (`created_at`);--> statement-breakpoint
CREATE TABLE `device_token` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`token_prefix` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_token_token_hash_unique` ON `device_token` (`token_hash`);--> statement-breakpoint
CREATE INDEX `device_token_user_id` ON `device_token` (`user_id`);