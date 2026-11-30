// Offline N02 operator helper, not part of service startup. No subprocesses.
import { constants as F, openSync, closeSync, fstatSync, statSync, readSync, fsyncSync, linkSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fromPolicy, mainQueues, roles } from '../../scripts/retention-queue-refs.mjs'

const check = ok => { if (!ok) throw new Error('invalid_input') }
const staging = '/run/nucleo-retention-access', secrets = '/etc/nucleo-retention/secrets'
const procPath = (fd, name) => `/proc/self/fd/${fd}/${name}`
function directory(dir, owner, privateLeaf) {
    check(path.isAbsolute(dir) && path.resolve(dir) === dir)
    const flags = F.O_RDONLY | F.O_DIRECTORY | F.O_NOFOLLOW
    let fd = openSync('/', flags), fenced = false
    try {
        for (const part of dir.slice(1).split('/')) {
            const next = openSync(procPath(fd, part), flags); closeSync(fd); fd = next
            const s = fstatSync(fd); check([owner, 0].includes(s.uid) && (fenced || !(s.mode & 0o022)))
            fenced ||= !(s.mode & 0o077)
        }
        const s = fstatSync(fd); check(s.uid === owner && (!privateLeaf || (s.mode & 0o7777) === 0o700))
        return fd
    } catch (e) { closeSync(fd); throw e }
}
export function readPrivateFile(dirFd, name, owner) {
    check(['.env','inventory.json'].includes(name))
    const fd = openSync(procPath(dirFd, name), F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK)
    try {
        const s = fstatSync(fd)
        check(s.isFile() && s.uid === owner && s.nlink === 1 && [0o400,0o600].includes(s.mode & 0o7777) && s.size > 0 && s.size <= 256*1024)
        const buf = Buffer.alloc(s.size + 1); let n = 0
        while (n <= s.size) { const got = readSync(fd, buf, n, buf.length-n, null); if (!got) break; n += got }
        check(n === s.size && fstatSync(fd).ctimeMs === s.ctimeMs)
        try { return new TextDecoder('utf-8', {fatal:true}).decode(buf.subarray(0,n)) } finally { buf.fill(0) }
    } finally { closeSync(fd) }
}
export function publish(dirFd, name, text) {
    check(['telegram-token','sqs-policy.json'].includes(name))
    const stage = procPath(dirFd, `.access-${randomUUID()}.partial`)
    const fd = openSync(stage, F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW | F.O_WRONLY, 0o600)
    try {
        try { writeFileSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
        linkSync(stage, procPath(dirFd, name)) // EEXIST even on a dangling symlink
    } finally { unlinkSync(stage) }
    fsyncSync(dirFd)
}

export function policyFor({region,account,queues}) {
    check(typeof account === 'string' && /^\d{12}$/.test(account) && queues && Object.keys(queues).length === 3)
    const env = {AWS_REGION:region}
    for (const key of Object.values(roles)) env[key] = queues[key].url
    const {mains} = mainQueues(env), arns = []
    for (const [role,q] of Object.entries(mains)) {
        const record = queues[roles[role]]
        check(q.account === account && record.QueueArn === q.arn)
        const raw = record.RedrivePolicy
        const target = fromPolicy(region, account, typeof raw === 'string' ? raw : JSON.stringify(raw))
        arns.push(q.arn, target.arn)
    }
    check(new Set(arns).size === 6)
    return {Version:'2012-10-17',Statement:[{Effect:'Allow',Action:'sqs:GetQueueAttributes',Resource:arns}]}
}

export function tokenFromDotenv(text) {
    // Accept only unambiguous, single-line assignments. Never expand or execute
    // any value. Reject multiline syntax rather than mistaking its contents for a key.
    let token
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim(); if (!line || line.startsWith('#')) continue
        const m = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z_0-9]*)[ \t]*=[ \t]*(.*)$/.exec(line); check(m)
        const value = /^(?:"([^"\\]*)"|'([^'\\]*)'|([^'"`\\#]*?))(?:[ \t]*#.*)?$/.exec(m[2]); check(value)
        if (m[1] !== 'TELEGRAM_BOT_TOKEN') continue
        const s = value[1] ?? value[2] ?? value[3].trim()
        check(token === undefined && /^[1-9]\d{0,19}:[A-Za-z0-9_-]{20,128}$/.test(s)); token = s
    }
    check(token !== undefined); return token
}
function main(args) {
    check(process.geteuid() === 0); process.umask(0o077)
    if (args.length === 1 && args[0] === 'policy') {
        const dir = directory(staging, 0, true)
        try { publish(dir, 'sqs-policy.json', JSON.stringify(policyFor(JSON.parse(readPrivateFile(dir, 'inventory.json', 0))), null, 2)+'\n') }
        finally { closeSync(dir) }
    } else {
        const [cmd,profile] = args; check(args.length === 2 && cmd === 'token' && (profile === '/home/nuclia/.hermes' ||
            /^\/home\/nuclia\/\.hermes\/profiles\/[A-Za-z0-9][A-Za-z0-9_-]*$/.test(profile)))
        const uid = statSync('/home/nuclia').uid; check(uid !== 0)
        const src = directory(profile, uid, false)
        let token
        try { token = tokenFromDotenv(readPrivateFile(src, '.env', uid)) } finally { closeSync(src) }
        const dest = directory(secrets, 0, true)
        try { publish(dest, 'telegram-token', token+'\n') } finally { closeSync(dest) }
    }
}
if (import.meta.main) {
    try { main(process.argv.slice(2)) }
    catch {
        console.error(process.argv[2] === 'token' ? 'Token não instalado. Pare e avise Felippe; não envie o token.' : 'Política não gerada. Pare e confira o inventário privado e o destino.')
        process.exitCode = 1
    }
}
