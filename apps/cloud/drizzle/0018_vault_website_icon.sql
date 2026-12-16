CREATE TABLE `vault_icon` (
	`vault_id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`content_type` text,
	`data_b64` text,
	`fetched_at` integer NOT NULL,
	FOREIGN KEY (`vault_id`) REFERENCES `vault`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `vault` ADD `website` text;