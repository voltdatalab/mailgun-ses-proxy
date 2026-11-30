// Deliberately independent of discovery, the executor and the report sender.
import { spawnSync } from 'node:child_process'
import { ghostSshArgs } from './newsletter-retention-ghost-snapshot.mjs'
import { checkTelegramAccess, observeQueues } from './retention-ops.mjs'

export function checkGhostTransport(spawn = spawnSync) {
    const r = spawn('/usr/bin/ssh', ghostSshArgs("printf '%s' retention-ssh-ok"), {
        env:{PATH:'/usr/bin:/bin', LANG:'C'}, stdio:['ignore','pipe','pipe'], encoding:'utf8',
        timeout:12000, killSignal:'SIGKILL', maxBuffer:4096, shell:false,
    })
    if (r.error || r.signal || r.status !== 0 || r.stdout !== 'retention-ssh-ok') throw new Error('ssh_access_failed')
}

export async function checkAccess({ env = process.env, sqs, ssh = checkGhostTransport, telegram = checkTelegramAccess } = {}) {
    // Busy queues are not a permission failure. All six identity-pinned reads
    // must have returned valid attributes; never expose even their counts.
    const probes = [ssh, async () => {
        const r = await observeQueues(env, sqs)
        if (Object.keys(r.queues).length !== 6) throw new Error('sqs_access_failed')
    }, telegram]
    const result = await Promise.allSettled(probes.map(probe => Promise.resolve().then(probe)))
    const [sshOk, sqsOk, telegramOk] = result.map(r => r.status === 'fulfilled')
    return { ok:sshOk && sqsOk && telegramOk, ssh:sshOk, sqs:sqsOk, telegram:telegramOk }
}

if (import.meta.main) {
    if (process.argv.length > 3 || (process.argv[2] !== undefined && process.argv[2] !== 'check')) {
        console.error('invalid_arguments'); process.exitCode = 64
    } else {
        const result = await checkAccess(); console.log(JSON.stringify(result)); process.exitCode = result.ok ? 0 : 1
    }
}
