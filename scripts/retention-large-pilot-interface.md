# Large-pilot interface (not an activation)

[Operator runbook: approvals, fixed files, nightly gates and receipts](../ops/retention/piloto-campanha-grande.md) · [Manual resume: consent and exact command](retention-pilot-resume.md)

## Nightly controller

`runRoutine(['nightly'], env, deps)` accepts exact `RETENTION_LARGE_PILOT=1` only with explicit `RETENTION_MODE=apply`. Missing or `0` leaves the normal route unchanged. Other values, including `''`, are OFF with `warnings.invalid_large_pilot_flag=1`. The ordinary small batch runs first at its own configured limit. Only the fixed pilot child receives `RETENTION_LIMIT=1`; neither a plan nor an executable is supplied in argv. The child reads the protected build, restore and NIGHT v2 evidence at the paths in the runbook. No CLI/env dependency overrides.

Offline `deps` provide the ordinary small transports plus `root`, `report` and `pilotWorker({root,env,config,control,day,claimFd,batchFd,deadlineMs,nowMs})`. `config` holds proxy/Ghost identity pins, `deps.utcNow` is UTC epoch milliseconds, `deps.now` substitutes for the process monotonic clock. The parent holds RUNNING across both reports, pins the UTC day before discovery and fsyncs its exclusive daily claim before launching the child. The private combined result adds `small` to the pilot summary; neither lane borrows the other's receipts or counts.

## Separate, exclusive setup API

[`retention-pilot-preseal.ts`](retention-pilot-preseal.ts) is the import-only API behind the [two fixed operator commands](../ops/retention/pilot-seal.md). The separate setup worker excludes all runners through cleanup, supplies distinct restricted primary clients, independent scope/count/cutoff and identity pins, `partSize:100`, original `manifestBytes: Uint8Array` (compact UTF-8 JSON + LF, ≤16 KiB) and a newly collected pinned Ghost snapshot. Never reconstruct the manifest from residual rows or derive approval from worker-controlled files.

1. `inspectPilotSeal({proxy:reader, manifestBytes, scope, ghost})` binds the single-entry manifest and checks the indexed source in one RR snapshot. `candidate_v2` yields a digest and part count, not a reservation.
2. Only after the single-campaign 7B restore is verified and **that candidate digest separately approved**, collect Ghost again and call `recordApprovedPilotSeal({proxy:reader, manifestBytes, scope, ghost}, writer, approvedPlanSha256)`. It rebuilds the exact plan, inserts only journal rows and independently reads back the complete open seal (version 0, ordinal 1, no receipts). Conflict, timeout, lost ACK or readback failure: reconcile; never replay. Neither API deletes source rows, resumes, closes or runs from nightly.
