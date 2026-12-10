import assert from 'node:assert/strict'

// SHOW GRANTS can include an authentication hash on MariaDB. Never dump its rows.
export function assertExactCiGrants(rows: string[], principal: string) {
    const shapes = rows.map(row => {
        const [left, right] = row.split(' TO ')
        // Only MariaDB's optional native password hash on the no-privilege marker
        // may follow the account. Any delegation option, role or extra scope fails.
        const account = left === 'GRANT USAGE ON *.*' ? right?.replace(/ IDENTIFIED BY PASSWORD '\*[0-9a-f]{40}'$/i, '') : right
        assert.ok(account?.replace(/[`']/g, '') === principal, 'unexpected grant recipient, authentication or grant option')
        const shape = left.replace(/`/g, '')
        return shape.replace(/SELECT \((?:id, messageId|messageId, id)\)/, 'SELECT (id, messageId)')
    })
    assert.deepEqual(shapes.sort(), [
        'GRANT USAGE ON *.*',
        'GRANT SELECT, DELETE ON mailgun_ci.NewsletterBatch',
        'GRANT SELECT, DELETE ON mailgun_ci.NewsletterMessages',
        'GRANT SELECT, DELETE ON mailgun_ci.NewsletterErrors',
        'GRANT SELECT, DELETE ON mailgun_ci.NewsletterNotifications',
        'GRANT SELECT, INSERT, UPDATE ON mailgun_ci.NewsletterRetentionLargeJournal',
        'GRANT SELECT ON mailgun_ci.NewsletterNotificationOrphan',
        'GRANT SELECT (id, messageId) ON mailgun_ci.SystemMails',
    ].sort())
}
