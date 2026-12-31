ALTER TABLE `api_key` ADD `created_by` text REFERENCES user(id) ON DELETE cascade;--> statement-breakpoint
CREATE INDEX `api_key_created_by` ON `api_key` (`created_by`);--> statement-breakpoint
-- Keys a service key minted: the service key's account (rows are kept after a revoke).
UPDATE `api_key` SET `created_by` = (SELECT k.`user_id` FROM `service_key` k WHERE k.`id` = `api_key`.`minted_by`)
 WHERE `minted_by` IS NOT NULL;--> statement-breakpoint
-- Every other key: only an owner can mint, so in a vault nobody ever joined the
-- minter is its creator. Where someone did join it is unknown: left NULL.
UPDATE `api_key` SET `created_by` = (SELECT v.`owner_id` FROM `vault` v WHERE v.`id` = `api_key`.`vault_id`)
 WHERE `created_by` IS NULL AND `minted_by` IS NULL
   AND NOT EXISTS (SELECT 1 FROM `vault_invite` i WHERE i.`vault_id` = `api_key`.`vault_id` AND i.`accepted_at` IS NOT NULL)
   AND EXISTS (SELECT 1 FROM `vault_member` m JOIN `vault` v ON v.`id` = m.`vault_id`
                WHERE m.`vault_id` = `api_key`.`vault_id` AND m.`user_id` = v.`owner_id` AND m.`role` = 'owner')
   AND NOT EXISTS (SELECT 1 FROM `vault_member` m JOIN `vault` v ON v.`id` = m.`vault_id`
                    WHERE m.`vault_id` = `api_key`.`vault_id` AND m.`user_id` <> v.`owner_id`);
