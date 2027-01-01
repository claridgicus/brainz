CREATE TABLE `decision_later` (
	`user_id` text NOT NULL,
	`vault_id` text NOT NULL,
	`decision_id` text NOT NULL,
	`until` integer,
	PRIMARY KEY(`user_id`, `vault_id`, `decision_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`vault_id`) REFERENCES `vault`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `decision_later_vault_id` ON `decision_later` (`vault_id`,`decision_id`);--> statement-breakpoint
CREATE TABLE `inbox_indexed` (
	`vault_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`vault_id`) REFERENCES `vault`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `pending_decision` (
	`vault_id` text NOT NULL,
	`decision_id` text NOT NULL,
	`asked_at` text NOT NULL,
	PRIMARY KEY(`vault_id`, `decision_id`),
	FOREIGN KEY (`vault_id`) REFERENCES `vault`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `push_subscription` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`label` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `push_subscription_user_id` ON `push_subscription` (`user_id`);