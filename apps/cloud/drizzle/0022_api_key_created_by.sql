ALTER TABLE `api_key` ADD `created_by` text REFERENCES user(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `api_key_vault_id` ON `api_key` (`vault_id`);--> statement-breakpoint
CREATE INDEX `api_key_created_by` ON `api_key` (`created_by`);--> statement-breakpoint
-- A vault that changes hands (a claim) takes the keys its old owner minted along,
-- also when a Worker from before this column does it.
CREATE TRIGGER `vault_owner_takes_keys` AFTER UPDATE OF `owner_id` ON `vault`
BEGIN
  UPDATE `api_key` SET `created_by` = NEW.`owner_id` WHERE `vault_id` = NEW.`id` AND `created_by` = OLD.`owner_id`;
END;--> statement-breakpoint
-- Whoever stops owning a vault loses the keys they minted on it, in person or
-- through a service key, and an archive only their service key could lift. A key
-- whose minter is unknown goes with that archive: it could be theirs, and the
-- archive was all that kept it off.
-- Triggers, so no path (nor a Worker from before this migration) can skip it.
CREATE TRIGGER `vault_owner_removed` AFTER DELETE ON `vault_member`
WHEN OLD.`role` = 'owner'
BEGIN
  DELETE FROM `api_key` WHERE `vault_id` = OLD.`vault_id`
     AND (`created_by` = OLD.`user_id` OR `minted_by` IN (SELECT `id` FROM `service_key` WHERE `user_id` = OLD.`user_id`));
  DELETE FROM `api_key` WHERE `vault_id` = OLD.`vault_id` AND `created_by` IS NULL AND NOT EXISTS (SELECT 1 FROM `service_key` k WHERE k.`id` = `api_key`.`minted_by`)
     AND EXISTS (SELECT 1 FROM `vault` v WHERE v.`id` = OLD.`vault_id` AND v.`owner_id` = OLD.`user_id` AND v.`archived_at` IS NOT NULL);
  UPDATE `vault` SET `archived_at` = NULL WHERE `id` = OLD.`vault_id` AND `owner_id` = OLD.`user_id` AND `archived_at` IS NOT NULL;
END;--> statement-breakpoint
CREATE TRIGGER `vault_owner_demoted` AFTER UPDATE OF `role` ON `vault_member`
WHEN OLD.`role` = 'owner' AND NEW.`role` <> 'owner'
BEGIN
  DELETE FROM `api_key` WHERE `vault_id` = OLD.`vault_id`
     AND (`created_by` = OLD.`user_id` OR `minted_by` IN (SELECT `id` FROM `service_key` WHERE `user_id` = OLD.`user_id`));
  DELETE FROM `api_key` WHERE `vault_id` = OLD.`vault_id` AND `created_by` IS NULL AND NOT EXISTS (SELECT 1 FROM `service_key` k WHERE k.`id` = `api_key`.`minted_by`)
     AND EXISTS (SELECT 1 FROM `vault` v WHERE v.`id` = OLD.`vault_id` AND v.`owner_id` = OLD.`user_id` AND v.`archived_at` IS NOT NULL);
  UPDATE `vault` SET `archived_at` = NULL WHERE `id` = OLD.`vault_id` AND `owner_id` = OLD.`user_id` AND `archived_at` IS NOT NULL;
END;--> statement-breakpoint
-- The same rules for writes, so one from a Worker before this migration can not
-- slip past the clean-up below. They abort: that Worker must not report success.
-- A service key mints only inside its prefix, and mints and archives only where
-- its account is an owner.
CREATE TRIGGER `api_key_service_mint` BEFORE INSERT ON `api_key`
WHEN EXISTS (SELECT 1 FROM `service_key` k WHERE k.`id` = NEW.`minted_by`
              AND NOT EXISTS (SELECT 1 FROM `vault_member` m JOIN `vault` v ON v.`id` = m.`vault_id`
                               WHERE m.`vault_id` = NEW.`vault_id` AND m.`user_id` = k.`user_id` AND m.`role` = 'owner'
                                 AND k.`vault_prefix` <> '' AND substr(v.`slug`, 1, length(k.`vault_prefix`)) = k.`vault_prefix`))
BEGIN
  SELECT RAISE(ABORT, 'this service key may not mint on this vault');
END;--> statement-breakpoint
CREATE TRIGGER `vault_archive_by_owner` BEFORE UPDATE OF `archived_at` ON `vault`
WHEN NEW.`archived_at` IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM `vault_member` m
                  WHERE m.`vault_id` = NEW.`id` AND m.`user_id` = NEW.`owner_id` AND m.`role` = 'owner')
BEGIN
  SELECT RAISE(ABORT, 'the vault account does not own this vault');
END;--> statement-breakpoint
-- No key is minted on an archived vault: it would work once the archive ends.
CREATE TRIGGER `api_key_vault_active` BEFORE INSERT ON `api_key`
WHEN EXISTS (SELECT 1 FROM `vault` v WHERE v.`id` = NEW.`vault_id` AND v.`archived_at` IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'this vault is archived');
END;--> statement-breakpoint
-- A key written with no minter is the creator's only when it was made together
-- with its vault (signup and create_vault give both rows one timestamp). Any
-- other is refused: it could be from an owner removed a moment ago, and nothing
-- in the database proves that nobody else ever joined.
CREATE TRIGGER `api_key_minter_known` BEFORE INSERT ON `api_key`
WHEN NEW.`created_by` IS NULL AND NEW.`minted_by` IS NULL
 AND NOT EXISTS (SELECT 1 FROM `vault` v JOIN `vault_member` m ON m.`vault_id` = v.`id` AND m.`user_id` = v.`owner_id` AND m.`role` = 'owner'
                  WHERE v.`id` = NEW.`vault_id` AND v.`created_at` = NEW.`created_at`)
BEGIN
  SELECT RAISE(ABORT, 'a key must name its minter');
END;--> statement-breakpoint
CREATE TRIGGER `api_key_minter_filled` AFTER INSERT ON `api_key`
WHEN NEW.`created_by` IS NULL AND NEW.`minted_by` IS NULL
BEGIN
  UPDATE `api_key` SET `created_by` = (SELECT v.`owner_id` FROM `vault` v WHERE v.`id` = NEW.`vault_id`) WHERE `id` = NEW.`id`;
END;--> statement-breakpoint
-- The same for the keys already here. One made together with its vault (the same
-- created_at) is its account's, shared or not.
UPDATE `api_key` SET `created_by` = (SELECT v.`owner_id` FROM `vault` v WHERE v.`id` = `api_key`.`vault_id`)
 WHERE `minted_by` IS NULL
   AND EXISTS (SELECT 1 FROM `vault` v JOIN `vault_member` m ON m.`vault_id` = v.`id` AND m.`user_id` = v.`owner_id` AND m.`role` = 'owner'
                WHERE v.`id` = `api_key`.`vault_id` AND v.`created_at` = `api_key`.`created_at`);--> statement-breakpoint
-- Where that account is no longer an owner, the key goes. This can't be undone,
-- and nothing below depends on it.
DELETE FROM `api_key`
 WHERE `minted_by` IS NULL
   AND EXISTS (SELECT 1 FROM `vault` v WHERE v.`id` = `api_key`.`vault_id` AND v.`created_at` = `api_key`.`created_at`
                AND NOT EXISTS (SELECT 1 FROM `vault_member` m
                                 WHERE m.`vault_id` = v.`id` AND m.`user_id` = v.`owner_id` AND m.`role` = 'owner'));--> statement-breakpoint
-- Only an owner can mint, so in a vault nobody ever joined the minter of any other
-- key is its creator. Where someone did join it is unknown: left NULL. An invite
-- cancelled as it was accepted left no trace, so a co-owner's key can be credited
-- to the creator here. It works either way, and now goes when the creator does.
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
                                 WHERE m.`vault_id` = `api_key`.`vault_id` AND m.`user_id` = k.`user_id` AND m.`role` = 'owner'));--> statement-breakpoint
-- And the archives they can no longer lift, with the keys of unknown minter
-- those kept off.
DELETE FROM `api_key`
 WHERE `created_by` IS NULL AND NOT EXISTS (SELECT 1 FROM `service_key` k WHERE k.`id` = `api_key`.`minted_by`)
   AND EXISTS (SELECT 1 FROM `vault` v WHERE v.`id` = `api_key`.`vault_id` AND v.`archived_at` IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM `vault_member` m
                                 WHERE m.`vault_id` = v.`id` AND m.`user_id` = v.`owner_id` AND m.`role` = 'owner'));--> statement-breakpoint
UPDATE `vault` SET `archived_at` = NULL
 WHERE `archived_at` IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM `vault_member` m
                    WHERE m.`vault_id` = `vault`.`id` AND m.`user_id` = `vault`.`owner_id` AND m.`role` = 'owner');
