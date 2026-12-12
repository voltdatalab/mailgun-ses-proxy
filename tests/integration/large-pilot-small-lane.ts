// Only called from the pinned, network-isolated MySQL 8.4 fixture. Substitute
// the subprocess transports, not discovery, gated dispatch, SQL apply or readback.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runSingleCampaign } from '../../service/newsletter-retention-single-campaign.js'
import { readGhostSnapshotFile } from '../../service/newsletter-retention-ghost-snapshot.js'
import { ghostStateSha256 } from '../../service/newsletter-retention-ghost-state.mjs'
import { operationalGate } from '../../scripts/retention-ops.mjs'
import type { Pool } from 'mariadb'
import type { ExecutorFixture } from './large-executor-mysql84.js'

const sha = (s:string) => createHash('sha256').update(s).digest('hex')
const totals = {recipients:1,delivered:0,failed:0,opened:0}, expected = {batches:1,messages:0,errors:1,notifications:0}
const ok = (obj:unknown) => ({status:0,signal:null,stderr:'',stdout:JSON.stringify(obj)+'\n'})
export function smallFixture(f:ExecutorFixture,root:string,siteId:string,env:NodeJS.ProcessEnv,ids:string[]) {
    const keyed = new Map(ids.map(id => [sha(id),id])), work=join(root,'RUNNING')
    const pins = (campaignSha256:string) => ({campaignSha256,databaseName:f.ghostTarget.database,serverUuid:f.uuid,expected:totals})
    async function snapshot(digest:string) {
        const id=keyed.get(digest); assert(id,'unexpected unsealed small campaign')
        return f.ghostTarget.db.$transaction(async tx => {
            const [{db,uuid,at}] = await tx.$queryRaw<{db:string;uuid:string;at:Date}[]>`SELECT DATABASE() db, @@server_uuid uuid, UTC_TIMESTAMP(3) at`
            assert.equal(db,f.ghostTarget.database); assert.equal(uuid,f.uuid)
            const recipients = await tx.$queryRaw<{digest:string;deliveredAt:null;failedAt:null;openedAt:null}[]>`SELECT digest,deliveredAt,failedAt,openedAt FROM FixtureGhostRecipients WHERE batchId=${id}`
            assert.equal(recipients.length,1); assert(recipients.every(x=>[x.deliveredAt,x.failedAt,x.openedAt].every(time=>time===null)))
            return {version:1,databaseName:db,serverUuid:uuid,readAtUtc:at.toISOString(),campaignSha256:digest,recipients,totals}
        },{isolationLevel:'RepeatableRead'})
    }
    return {
        ghostTotals:async (digest:string) => (await snapshot(digest)).totals,
        observe:async (pool:Pool,site:string) => {
            assert.equal(site,siteId)
            const options={env,sqs:{send:async (cmd:{input:{QueueUrl:string}}) => {
                const name=cmd.input.QueueUrl.split('/').at(-1); assert(name)
                const arn='arn:aws:sqs:us-east-1:123456789012:'
                return {Attributes:{QueueArn:arn+name,ApproximateNumberOfMessages:'0',ApproximateNumberOfMessagesNotVisible:'0',ApproximateNumberOfMessagesDelayed:'0',
                    ...(name.length===1 ? {RedrivePolicy:JSON.stringify({deadLetterTargetArn:arn+name+'-dlq'})} : {})}}
            }}}
            return operationalGate(pool,site,options)
        },
        spawn:async (exe:string,args:string[]) => {
            assert(existsSync(join(work,'BATCH')) && !existsSync(join(root,'PAUSE')))
            if(exe===process.execPath) {
                const [script,digest,file]=args; assert.equal(args.length,3); assert(script.endsWith('/newsletter-retention-ghost-snapshot.mjs'))
                assert.equal(dirname(file),work); const snap=await snapshot(digest)
                await writeFile(file,JSON.stringify(snap)+'\n',{mode:0o600,flag:'wx'})
                return ok({state:'snapshot_written',totals:snap.totals,ghostStateSha256:ghostStateSha256(pins(digest),snap)})
            }
            const [opt,script,digest,counts,ghost,flag,file,apply]=args
            assert.equal(exe,'/opt/nucleo-retention/bin/bun'); assert(script.endsWith('/newsletter-retention-single-campaign.ts'))
            assert.deepEqual([args.length,opt,counts,ghost,flag,dirname(file),apply],[8,'--no-env-file','1,0,1,0','1,0,0,0','--ghost-snapshot',work,'--apply']); assert(keyed.has(digest))
            const {snapshot:body,sha256}=await readGhostSnapshotFile(file,pins(digest))
            const proxy=f.restricted.client(), readback=f.restricted.client()
            try {
                const receipt=await runSingleCampaign({proxy,readback,scope:{siteId,databaseName:f.database,serverUuid:f.uuid,campaignSha256:digest,expected},
                    apply:true,ghostSource:'snapshot-file',readGhost:async()=>body})
                return ok({...receipt,ghostSnapshotSha256:sha256,ghostStateSha256:ghostStateSha256(pins(digest),body)})
            } finally {await Promise.all([proxy.$disconnect(),readback.$disconnect()])}
        },
    }
}
