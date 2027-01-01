ALTER TABLE `oauth_code` ADD `replayed_at` integer;--> statement-breakpoint
ALTER TABLE `oauth_grant` ADD `code_hash` text;--> statement-breakpoint
CREATE INDEX `oauth_grant_code_hash` ON `oauth_grant` (`code_hash`);