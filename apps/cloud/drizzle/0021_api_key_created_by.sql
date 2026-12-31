ALTER TABLE `api_key` ADD `created_by` text REFERENCES user(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `api_key_vault_id` ON `api_key` (`vault_id`);--> statement-breakpoint
CREATE INDEX `api_key_created_by` ON `api_key` (`created_by`);--> statement-breakpoint
-- A vault that changes hands (a claim) takes the keys its old owner minted along,
-- also when a Worker from before this column does it.
CREATE TRIGGER `vault_owner_takes_keys` AFTER UPDATE OF `owner_id` ON `vault`
BEGIN
  UPDATE `api_key` SET `created_by` = NEW.`owner_id` WHERE `vault_id` = NEW.`id` AND `created_by` = OLD.`owner_id`;
END;--> statement-breakpoint
-- Only an owner can mint, so in a vault nobody ever joined the minter of a key
-- no service key minted is its creator. Where someone did join it is unknown: left NULL.
UPDATE `api_key` SET `created_by` = (SELECT v.`owner_id` FROM `vault` v WHERE v.`id` = `api_key`.`vault_id`)
 WHERE `minted_by` IS NULL
   AND NOT EXISTS (SELECT 1 FROM `vault_invite` i WHERE i.`vault_id` = `api_key`.`vault_id` AND i.`accepted_at` IS NOT NULL)
   AND EXISTS (SELECT 1 FROM `vault_member` m JOIN `vault` v ON v.`id` = m.`vault_id`
                WHERE m.`vault_id` = `api_key`.`vault_id` AND m.`user_id` = v.`owner_id` AND m.`role` = 'owner')
   AND NOT EXISTS (SELECT 1 FROM `vault_member` m JOIN `vault` v ON v.`id` = m.`vault_id`
                    WHERE m.`vault_id` = `api_key`.`vault_id` AND m.`user_id` <> v.`owner_id`);--> statement-breakpoint
-- Keys of a service key whose account already lost the vault: gone for good, so
-- inviting that account back does not revive them.
DELETE FROM `api_key`
 WHERE EXISTS (SELECT 1 FROM `service_key` k WHERE k.`id` = `api_key`.`minted_by`
                AND NOT EXISTS (SELECT 1 FROM `vault_member` m
                                 WHERE m.`vault_id` = `api_key`.`vault_id` AND m.`user_id` = k.`user_id` AND m.`role` = 'owner'));
