# Disposable large-journal CI

`.github/workflows/retention-mysql84.yaml` runs on every `pull_request` base
(including the stacked #36 and draft updates), not on `pull_request_target`.
The check name is **Retention / MySQL 8.4.7**; an administrator must select
that check in branch protection/rulesets if a merge gate is desired. Do not
use `[skip ci]` on the triggering commit. Pushing a new, non-skipped commit to
the PR head delivers `pull_request.synchronize`; the legacy CI's base filter
(`main`, `caprover`) does not apply here. Do not rely on manual dispatch for a
new workflow that is not yet on the default branch. There is no publish/deploy step.

The hosted Ubuntu runner prepares a fixture image from a source allowlist and
the npm lock. Only the image build needs the public registries. Runtime uses
the resulting local image ID, non-root MySQL, private tmpfs, no bind mount,
no capabilities, no Docker socket, and `--network none`. The test checks
`/sys/class/net` contains only `lo`, and uses only private Unix sockets with
mysqld TCP and X Protocol disabled. Docker Desktop is unsupported: its VM
can expose additional tunnel devices even with `--network none`. Do not
weaken the guard or point this fixture at an existing database.

Each collation gets its own fresh mysqld/data directory and independent writer
and observer pools. The database/server default is `utf8mb4_0900_ai_ci`;
Newsletter tables and FixtureKey must use `utf8mb4_unicode_ci`. Session
collation is selected at handshake on **every** pooled connection, not via a
one-off `SET` on a random connection. The workflow supplies all three
collations and checks every result; a green check requires all three.

The companion **Restricted single campaign** matrix tests the manual seal CLI
through TCP in the disposable service's network namespace. The unprivileged
worker uses the two literal `@127.0.0.1` accounts, a separately obtained
public key and the real policy parser, credentials reader, transaction guards,
journal SQL and receipt publication. Only the authority filesystem/owner,
service identity and Ghost transport are fixtures. The approved digest comes
from the seed, never from a CLI receipt. Four required markers per collation
cover read-only inspection, a governed but mismatched digest with no journal,
publication plus independent readback, and exact grants with no DELETE.
No database is contacted by the image build's `--offline-policy` smoke test.

The harness invokes `exerciseLargeMigrations` on two exclusively owned empty
schemas (clean deploy and manually preapplied journal, including drift refusal).
Only the private fixture account receives schema-level DDL rights. It invokes
`exerciseLargeSnapshot` against the migrated schema and passes a separate
observer client for concurrent source changes. The journal and snapshot tests
use the selected Prisma adapter collation; the migration CLI uses its own
connector. An absent hook or missing migration asset fails the check.

Two real transactions contend to reserve the same campaign. An independent
session holds the header for ten seconds and observes the InnoDB waiter in
`performance_schema.data_locks`; the contender must fail without
mutating rows or recording a receipt. CI reports the client rejection latency;
a Prisma deadline alone is not a server-side lock wait limit. A private Unix-socket relay forwards
the adapter's COMMIT to mysqld, withholds the actual OK packet and closes the
connection. The API must report an unknown commit; a direct observer verifies
the receipt and affected rows without replay. This covers a lost reply after
commit, not every possible outage or a server crash during redo flush.
