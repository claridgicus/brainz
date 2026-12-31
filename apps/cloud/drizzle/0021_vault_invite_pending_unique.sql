-- At most one pending invite per (vault, email), enforced by the database
-- (SPEC-CLOUD.md Wave M). Older code could leave rows that break that, or that
-- could come back to life, so they go first.
-- 1. All but the newest pending invite of an address.
DELETE FROM `vault_invite` WHERE `accepted_at` IS NULL AND EXISTS (
	SELECT 1 FROM `vault_invite` n
	WHERE n.`vault_id` = `vault_invite`.`vault_id` AND n.`email` = `vault_invite`.`email` AND n.`accepted_at` IS NULL
		AND (n.`created_at`, n.`rowid`) > (`vault_invite`.`created_at`, `vault_invite`.`rowid`));--> statement-breakpoint
-- 2. Pending invites whose inviter is no longer an owner of the vault.
DELETE FROM `vault_invite` WHERE `accepted_at` IS NULL AND NOT EXISTS (
	SELECT 1 FROM `vault_member` o
	WHERE o.`vault_id` = `vault_invite`.`vault_id` AND o.`user_id` = `vault_invite`.`invited_by` AND o.`role` = 'owner');--> statement-breakpoint
-- 3. Pending invites to someone who is already a member.
DELETE FROM `vault_invite` WHERE `accepted_at` IS NULL AND EXISTS (
	SELECT 1 FROM `vault_member` m JOIN `user` u ON u.`id` = m.`user_id`
	WHERE m.`vault_id` = `vault_invite`.`vault_id` AND lower(u.`email`) = `vault_invite`.`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `vault_invite_pending_unique` ON `vault_invite` (`vault_id`,`email`) WHERE accepted_at IS NULL;