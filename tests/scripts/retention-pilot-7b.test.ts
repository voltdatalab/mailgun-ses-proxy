// Exercise the actual generated programs, not a second implementation. No SQL
// client, ssh, encryption, or VM is launched (even on the positive path).
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, expect, it } from 'vitest'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const campaign = hash('campaign'), site = 'site', db = 'proxy', uuid = '00000000-0000-0000-0000-000000000001'
const tables = 'NewsletterBatch NewsletterMessages NewsletterErrors NewsletterNotifications NewsletterNotificationOrphan SystemMails'.split(' ')
const entry = {campaignSha256:campaign,counts:{batches:5,messages:5,errors:0,notifications:0},ghost:{recipients:5,delivered:0,failed:0,opened:0}}
const bytes = (campaigns: (typeof entry)[]) => JSON.stringify({version:1,siteId:site,databaseName:db,serverUuid:uuid,
    createdAtUtc:'2025-04-01T00:00:00.000Z',cutoffUtc:'2025-01-01T00:00:00.000Z',campaigns,skips:[]})+'\n'
let sql7: string, filter: string
beforeAll(()=>{
    const render=spawnSync('python3',['-I','ops/retention/render-pilot-7b.py'],{encoding:'utf8'})
    expect(render.status,render.stderr).toBe(0)
    const blocks=[...render.stdout.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(m=>m[1]); expect(blocks).toHaveLength(11)
    for (const b of blocks) expect(spawnSync('bash',['--noprofile','--norc','-n'],{input:b}).status).toBe(0)
    const python=(name:string)=>render.stdout.match(new RegExp(`${name} <<'PY'[^\\n]*\\n([\\s\\S]*?)\\nPY\\n`))![1]
    sql7=python('SQL7'); filter=python('COUNT_FILTER')
})
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0)) rmSync(dir,{recursive:true})})
function fixture(raw:string,pin=hash(raw),h=campaign) {
    const dir=mkdtempSync(join(tmpdir(),'pilot-7b-')); dirs.push(dir)
    const file=join(dir,'manifesto.json');writeFileSync(file,raw,{mode:0o600})
    const generate=(mode='dump')=>spawnSync('python3',['-I','-c',sql7,mode,file,pin,site,db,uuid,'8.4.0','MySQL Community Server - GPL',
        'caching_sha2_password','999999','16777216','10',h],{encoding:'utf8'})
    const parse=(input:string)=>spawnSync('python3',['-I','-c',filter,file,pin,'16777216',h,...tables],
        {input,encoding:'utf8',stdio:['pipe','pipe','pipe','pipe','ignore','pipe','pipe']})
    return {generate,parse}
}
it('refuses 0, multiple (including repeats), wrong campaign and changed bytes before producing SQL or consuming frames',()=>{
    const one=bytes([entry])
    for (const f of [fixture(bytes([])),fixture(bytes([entry,entry])),fixture(bytes([entry,{...entry,campaignSha256:hash('other')}])),
        fixture(one,hash(one),hash('wrong')),fixture(one+' ',hash(one))]) {
        for (const mode of ['packet','plan','estimate','dump']) {
            const out=f.generate(mode);expect(out.status).toBe(1);expect(out.stdout).toBe('')
        }
        const out=f.parse('7B/1 REFUSED\n'); expect(out.status).toBe(1);expect(out.stdout).toBe('')
    }
})
it('accepts a complete ordered synthetic stream only; writes six totals/cover after END7B and EOF',()=>{
    const f=fixture(bytes([entry])), hex=(s:string)=>Buffer.from(s).toString('hex').toUpperCase()
    const cols=['id siteId fromEmail contents batchId created','id messageId toEmail newsletterBatchId created formatedContents recipientData',
        'id toEmail error created newsletterBatchId messageId formatedContents recipientData','id type notificationId messageId rawEvent timestamp created',
        'id notificationId messageId type timestamp rawEvent reason created reconciledAt','id messageId fromEmail toEmail subject contents created updated status'].map(s=>s.split(' '))
    const lines=['7B/1 STREAM','BEGIN7B',...tables.map((t,i)=>`${t}\tCREATE TABLE \`${t}\` (\\n${cols[i].map(c=>`  \`${c}\` varchar(32)`).join(',\\n')}\\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`)]
    const counts=[5,5,0,0,0,0]
    for (const [i,t] of tables.entries()) {
        lines.push(`C\t${campaign}\t${t}\t${counts[i]}`)
        for (let j=0;j<counts[i];j++) {
            const row:Record<string,string>={id:(i?'m':'b')+j,siteId:site,batchId:'campaign',messageId:'ses'+j,newsletterBatchId:'b'+j}
            lines.push(['R',campaign,t,...cols[i].map(c=>hex(row[c]??'fixture'))].join('\t'))
        }
    }
    const stream=[...lines,'END7B',''].join('\n'), ok=f.parse(stream)
    expect(ok.status).toBe(0);expect(ok.stdout).toMatch(/COMMIT;\n$/)
    expect(ok.output[6]).toBe([campaign,...counts].join('\t')+'\n')
    for (const bad of [stream.replace('END7B\n',''),stream+'extra\n',stream.replace(`${tables[4]}\t0`,`${tables[4]}\t1`),
        stream.replace(`C\t${campaign}`,`C\t${hash('other')}`),stream.replace(`C\t${campaign}\t${tables[0]}\t5`,`C\t${campaign}\t${tables[0]}\t4`)]) {
        const refusal=f.parse(bad);expect(refusal.status).toBe(1);expect(refusal.output[6]).toBe('')
    }
})
it('gates six counts and collision probes in RR before BEGIN7B; projects only B/M/E/N',()=>{
    const f=fixture(bytes([entry])), out=f.generate(); expect(out.status,out.stderr).toBe(0)
    const [before,payload]=out.stdout.split("SELECT 'BEGIN7B';")
    expect(before).toContain('WITH CONSISTENT SNAPSHOT, READ ONLY'); expect(before).toContain('@n0=5 AND @n1=5 AND @n2=0 AND @n3=0 AND @n4=0 AND @n5=0')
    for (const source of tables.slice(1,3)) for (const target of [tables[4],tables[5],source===tables[1]?tables[2]:tables[1]]) {
        expect(before.split('\n').some(s=>s.includes(`\`${source}\` x FORCE INDEX`) && s.includes(`\`${target}\` z FORCE INDEX`))).toBe(true)
    }
    expect(before).toContain('ON z.notificationId=y.notificationId');expect(before).toContain('2*@peak+1024<16777216')
    expect(payload.match(/^SELECT 'R',/gm)).toHaveLength(4);expect(payload).toContain("COMMIT;\nSELECT 'END7B';")
    expect(f.parse('7B/1 REFUSED\n').status).toBe(79);expect(f.parse('7B/1 STREAM\nBEGIN7B\n').status).toBe(1)
})
