# Single-campaign operator command (Ghost-authoritative)

Run from the reviewed checkout with locked dependencies, a generated Prisma client and Bun. This is a foreground process, not the proxy entrypoint; do not run `start`, migrations, workers or a scheduler. No archive, queue or service restart is needed. The legacy historical-archive path is separate.

Provide trusted target pins independently of the database being checked: `NUCLEO_SITE_ID`, `NUCLEO_PROXY_DATABASE_NAME`, `NUCLEO_PROXY_SERVER_UUID`, `NUCLEO_GHOST_DATABASE_NAME`, `NUCLEO_GHOST_SERVER_UUID`. Supply `NUCLEO_PROXY_DATABASE_URL` and `NUCLEO_GHOST_DATABASE_URL` through the protected operator environment, not arguments or chat. Use a secure loopback tunnel or authenticated TLS. Proxy permissions: SELECT on the scoped tables, DELETE on the four newsletter tables only. Ghost: SELECT on `emails` and `email_recipients` only. The Ghost reader targets MySQL and opens a new read-only snapshot each time.

`npm run retention:newsletter:campaign -- CAMPAIGN_SHA256 B,M,E,N RECIPIENTS,DELIVERED,FAILED,OPENED`

Arguments are the approved SHA-256 of the common Ghost email ID/proxy batch ID and the independently expected counts, in the exact order shown. Default is preflight only. Append `--apply` **only** after approval for that campaign; it repeats all checks, it does not consume a previous preflight as evidence. Run outside active sends: serializable selection may block inserts for the tenant depending on indexes. Take separate tablespace/filesystem measurements before and after a real run; do not rebuild tables.

Success is `committed_readback_ok`, not merely a successful COMMIT. Affected-row mismatch aborts the transaction. On `commit_unknown`, `committed_readback_failed`, disconnection or missing final output, stop and reconcile independently, never retry automatically. No recovery/backup assertion is implied.
