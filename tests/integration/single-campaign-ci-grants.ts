import assert from 'node:assert/strict'

// SHOW GRANTS can include an authentication hash on MariaDB. Never dump its rows.
export function assertExactCiGrants(rows: string[], principal: string, database = 'mailgun_ci') {
    assert.match(database, /^[a-z][a-z0-9_]{1,63}$/)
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
        `GRANT SELECT, DELETE ON ${database}.NewsletterBatch`,
        `GRANT SELECT, DELETE ON ${database}.NewsletterMessages`,
        `GRANT SELECT, DELETE ON ${database}.NewsletterErrors`,
        `GRANT SELECT, DELETE ON ${database}.NewsletterNotifications`,
        `GRANT SELECT, INSERT, UPDATE ON ${database}.NewsletterRetentionLargeJournal`,
        `GRANT SELECT ON ${database}.NewsletterNotificationOrphan`,
        `GRANT SELECT (id, messageId) ON ${database}.SystemMails`,
    ].sort())
}
