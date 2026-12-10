// Hosted job only. Independent of (and never renders or runs) the DBA template.
import assert from 'node:assert/strict'
import { createConnection } from 'mariadb'
import { singleCampaignCiTarget } from './single-campaign-ci-target.ts'

async function provision() {
    const { versionPattern, connection } = singleCampaignCiTarget(process.env)
    const secret = process.env.RETENTION_CI_PASSWORD
    assert.ok(secret && /^[a-f0-9]{64}$/.test(secret), 'requires a fresh CI-only password')
    assert.ok(connection.password === 'ci-password' && process.env.CI_DB_ROOT_PASSWORD === 'ci-root-password', 'requires disposable service credentials')
    const db = await createConnection({ ...connection, user: 'root', password: 'ci-root-password' })
    try {
        const [row] = await db.query('SELECT DATABASE() AS db, CURRENT_USER() AS principal, VERSION() AS version, SUBSTRING_INDEX(USER(), \'@\', -1) AS peer')
        assert.equal(row.db, 'mailgun_ci'); assert.match(row.principal, /^root@/)
        assert.match(row.version, versionPattern)
        // Published service ports can NAT loopback to the runner's bridge address.
        // Grant to that exact peer (no %); reconnects must take the same route.
        assert.match(row.peer, /^[a-zA-Z0-9.:-]+$/)
        if (process.env.GITHUB_JOB === 'single-campaign-mysql84') {
            // Disposable fixture observer only; never grant monitoring to the executor.
            for (const table of ['data_locks', 'data_lock_waits', 'events_transactions_current']) {
                await db.query(`GRANT SELECT ON performance_schema.${table} TO 'ci'@'%'`)
            }
        }
        const principal = `'retention_ci'@'${row.peer}'`
        await db.query(`CREATE USER ${principal} IDENTIFIED BY ?`, [secret])
        for (const table of ['NewsletterBatch', 'NewsletterMessages', 'NewsletterErrors', 'NewsletterNotifications']) {
            await db.query(`GRANT SELECT, DELETE ON mailgun_ci.${table} TO ${principal}`)
        }
        await db.query(`GRANT SELECT, INSERT, UPDATE ON mailgun_ci.NewsletterRetentionLargeJournal TO ${principal}`)
        await db.query(`GRANT SELECT ON mailgun_ci.NewsletterNotificationOrphan TO ${principal}`)
        await db.query(`GRANT SELECT (id, messageId) ON mailgun_ci.SystemMails TO ${principal}`)
    } finally { await db.end() }
}

// Connector exceptions may contain CREATE USER parameters. Emit no SQL or secret.
provision().catch(() => { console.error('Disposable retention account provisioning refused or failed'); process.exitCode = 1 })
