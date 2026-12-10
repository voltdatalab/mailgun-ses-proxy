-- Additive only. Removing this ledger would destroy receipts AND release campaign
-- reservations, even for partially processed campaigns. Never drop it as an app rollback.
CREATE TABLE `NewsletterRetentionLargeJournal` (
    `planSha256` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `ordinal` INTEGER NOT NULL,
    `siteId` VARCHAR(191) NULL,
    `batchId` VARCHAR(191) NULL,
    `entrySha256` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `bodyJson` LONGTEXT NOT NULL,
    `rowCount` INTEGER NOT NULL,
    `status` VARCHAR(12) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    `createdAtUtc` DATETIME(3) NOT NULL,
    `committedAtUtc` DATETIME(3) NULL,
    `affectedRows` INTEGER NULL,
    `stateVersion` INTEGER NOT NULL DEFAULT 0,
    `finalEvidenceJson` TEXT NULL,

    PRIMARY KEY (`planSha256`, `ordinal`),
    -- Only the header has non-NULL campaign keys. A competing seal, even with a
    -- different manifest, cannot reserve the same tenant/batch. No release on completion.
    UNIQUE INDEX `uq_retention_large_campaign` (`siteId`, `batchId`),
    CONSTRAINT `ck_retention_large_shape` CHECK (
        (`ordinal` = 0 AND `siteId` IS NOT NULL AND `batchId` IS NOT NULL
            AND `entrySha256` = `planSha256` AND `rowCount` = 0 AND `affectedRows` IS NULL AND (
                (((`status` = 'open' AND `stateVersion` >= 0) OR (`status` = 'suspended' AND `stateVersion` > 0))
                    AND `committedAtUtc` IS NULL AND `finalEvidenceJson` IS NULL)
                OR (`status` = 'small_done' AND `stateVersion` = 0 AND `committedAtUtc` IS NULL AND `finalEvidenceJson` IS NULL)
                OR (`status` = 'closed' AND `stateVersion` > 0 AND `committedAtUtc` IS NOT NULL AND `finalEvidenceJson` IS NOT NULL)
            ))
        OR (`ordinal` > 0 AND `stateVersion` = 0 AND `finalEvidenceJson` IS NULL AND `siteId` IS NULL AND `batchId` IS NULL AND `rowCount` BETWEEN 1 AND 500 AND (
            (`status` = 'pending' AND `committedAtUtc` IS NULL AND `affectedRows` IS NULL)
            OR (`status` = 'committed' AND `committedAtUtc` IS NOT NULL
                AND `affectedRows` IS NOT NULL AND `affectedRows` = `rowCount`)
        ))
    )
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
