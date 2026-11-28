# Single-campaign operator command (Ghost-authoritative)

Run from the reviewed checkout with locked dependencies, a generated Prisma client and Bun. This is a foreground process, not the proxy entrypoint; do not run `start`, migrations, workers or a scheduler. No archive, queue or service restart is needed. The legacy historical-archive path is separate.

Provide trusted target pins independently of the database being checked: `NUCLEO_SITE_ID`, `NUCLEO_PROXY_DATABASE_NAME`, `NUCLEO_PROXY_SERVER_UUID`, `NUCLEO_GHOST_DATABASE_NAME`, `NUCLEO_GHOST_SERVER_UUID`. Supply `NUCLEO_PROXY_DATABASE_URL` and `NUCLEO_GHOST_DATABASE_URL` through the protected operator environment, not arguments or chat. Use a secure loopback tunnel or authenticated TLS. Proxy permissions: SELECT on the scoped tables, DELETE on the four newsletter tables only. Ghost: SELECT on `emails` and `email_recipients` only. The Ghost reader targets MySQL and opens a new read-only snapshot each time.

`npm run retention:newsletter:campaign -- CAMPAIGN_SHA256 B,M,E,N RECIPIENTS,DELIVERED,FAILED,OPENED`

Arguments are the approved SHA-256 of the common Ghost email ID/proxy batch ID and the independently expected counts, in the exact order shown. Default is preflight only. Append `--apply` **only** after approval for that campaign; it repeats all checks, it does not consume a previous preflight as evidence. Run outside active sends: serializable selection may block inserts for the tenant depending on indexes. Take separate tablespace/filesystem measurements before and after a real run; do not rebuild tables.

Success is `committed_readback_ok`, not merely a successful COMMIT. Affected-row mismatch aborts the transaction. On `commit_unknown`, `committed_readback_failed`, disconnection or missing final output, stop and reconcile independently, never retry automatically. No recovery/backup assertion is implied.

## Separate clusters: Ghost snapshot file

On the trusted Linux controller, run `node scripts/newsletter-retention-ghost-snapshot.mjs CAMPAIGN_SHA256 /absolute/private/new.json`. This reads the Ghost MySQL service over the pinned N01 SSH route through its existing container and writes only the scoped pseudonymous snapshot. Use a trusted existing owner-only directory (0700, non-writable ancestors), outside the checkout/workspace. The destination must not already exist. Keep the file private: recipient digests are pseudonymous, not anonymous. Transfer it over the protected channel or mount it read-only at the executor, owned by its UID with mode 0600. Do not post it or include it in CI artifacts.

Add `--ghost-snapshot /absolute/private/new.json` to the one-campaign command. No Ghost connection URL is used, but the expected Ghost database name and server UUID must still come from independent configuration. The operator is responsible for the origin of the file; mode and checksum alone are not authentication. Future-dated snapshots or snapshots older than one hour are refused. The same live proxy recipient/outcome checks apply.

`ghostSnapshotSha256` identifies the exact preflight input bytes. `ghostStateSha256` commits to the scoped, sorted recipient states and totals, not to collection time. After an approved apply in file mode the state is `committed_proxy_verified_ghost_pending`, not a claim about the live Ghost. Generate a **new** file after the commit and compare its `ghostStateSha256` to the receipt; the two **file** hashes are expected to differ. Do not rerun apply to perform this comparison.
