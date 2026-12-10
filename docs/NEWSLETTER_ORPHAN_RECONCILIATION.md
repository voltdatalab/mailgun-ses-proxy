# Newsletter orphan reconciliation

The standard CapRover application image contains the reconciliation command. There is no separate reconciliation image, startup hook, scheduler, or automatic scan.

## Safety contract

- Reconciliation is explicit and bounded to one opaque `notificationId`.
- It must be run only after an operator has verified that the parent newsletter message exists.
- The notification upsert and `reconciledAt` update run in one database transaction.
- A new orphan keeps the exact incoming SES body or SNS envelope for diagnostics. Reconciliation never rewrites or deletes that payload. It inserts a compact linked notification, or leaves an existing linked notification untouched. An unrecognizable orphan payload fails reconciliation rather than silently inserting `{}`.
- Previously stored compact orphans (`{}` or `{"eventType":"Bounce"}`) can still be reconciled. The old bounce marker has no recoverable type, subtype, or transport; it keeps its existing permanent/suppress-bounce response.
- Re-running an already reconciled ID returns `already_reconciled` without writing.
- The command prints only the sanitized result and never prints the identifier or payload.

## Event storage and API compatibility

New linked newsletter notifications store `{}` for non-bounces. Bounces retain only `eventType` and the available `bounce.bounceType` / `bounce.bounceSubType`. Each category is kept verbatim if it is 1–64 ASCII letters, digits, underscores or hyphens; malformed values are omitted independently, not truncated. SNS bounces retain a minimal `Type` / `Message` envelope. Full newsletter history is not backfilled, and transactional notifications still store their original bodies.

| Bounce in full or new compact row | Current `/events` severity / reason | After reader rollback to `adf9b78` |
| --- | --- | --- |
| Direct SES, including `Transient` | `permanent` / `suppress-bounce` | Same |
| SNS `Transient` | Both absent | Same |
| Other SNS bounces, including missing bounce type | `permanent` / `suppress-bounce` | Both absent |

Only the third row is an intentional API change from the base reader. The categories are diagnostic storage, not a new public bounce classification. Rolling back instead to the intermediate `7b09fa39` reader unwraps SNS and returns `permanent` / `suppress-bounce` for **all** bounces, including SNS `Transient`.

## Build verification

`npm run build` and `bun run build` fail unless both runtime artifacts exist:

- `dist/server.js`
- `dist/scripts/reconcile-newsletter-orphan.js`

The CapRover `captain-definition` uses the standard `dockerfile`, so the verified reconciler artifact is shipped in the same image as the application.

## Authorized operation

From an explicitly approved shell inside the deployed application image:

```sh
RECONCILE_ORPHAN_NOTIFICATION_ID='<opaque-id>' bun run reconcile:newsletter-orphan
```

Do not place the ID in shared logs, a scheduler, image configuration, or committed files. Running the command is a production database mutation and requires separate authorization, health checks, and readback evidence.
