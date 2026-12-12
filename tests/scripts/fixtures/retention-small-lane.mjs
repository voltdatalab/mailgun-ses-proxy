// Transport-only fixture. The controller still creates, pins and reloads a real
// private manifest, executes the normal batch and reports it under RUNNING/BATCH.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export function emptySmallLane(root,env) {
    env.CREDENTIALS_DIRECTORY = join(root,'credentials')
    mkdirSync(env.CREDENTIALS_DIRECTORY,{recursive:true,mode:0o700})
    const pw=join(env.CREDENTIALS_DIRECTORY,'proxy-password')
    if (!existsSync(pw)) writeFileSync(pw,'fixture-only\n',{mode:0o400,flag:'wx'})
    return {openPool:async () => ({end:async () => {}}),
        discover:async ({siteId,databaseName,serverUuid}) => {
            const now=Date.now()
            return {version:1,siteId,databaseName,serverUuid,createdAtUtc:new Date(now).toISOString(),
                cutoffUtc:new Date(now-90*86_400_000).toISOString(),campaigns:[],skips:[]}
        }}
}
