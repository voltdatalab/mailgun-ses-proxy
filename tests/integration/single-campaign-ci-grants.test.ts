import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { assertExactCiGrants } from './single-campaign-ci-grants'

// Read as text only. Ensure the DBA example cannot execute as shipped and that
// it describes exactly the same grants the live server must report in CI.
const sql = readFileSync(new URL('../../ops/retention/mysql-user.sql', import.meta.url), 'utf8')
const principal = 'retention_ci@127.0.0.1', quoted = "'retention_ci'@'127.0.0.1'"
const usage = `GRANT USAGE ON *.* TO ${quoted}`
const example = sql.split('\n').filter(line => line.startsWith('-- GRANT ')).map(line => line.slice(3, -1)
    .replace('`PROXY_SCHEMA`', '`mailgun_ci`').replace("'newsletter_retention'@'SOURCE_IP'", quoted))

test('manual template is inert, has no password literal and specifies precisely the CI grant contract', () => {
    expect(sql.split('\n').every(line => !line.trim() || line.startsWith('-- ') || line === '--')).toBe(true)
    expect(sql.match(/^-- CREATE USER .*$/gm)).toEqual(["-- CREATE USER 'newsletter_retention'@'SOURCE_IP' IDENTIFIED BY <SECRET_LITERAL>;"])
    assertExactCiGrants([usage, ...example], principal)
    assertExactCiGrants([`${usage} IDENTIFIED BY PASSWORD '*${'A'.repeat(40)}'`, ...example], principal)
})

test('exact grants follow only the independently pinned disposable executor schema', () => {
    const database = 'j0123456789abcdef'
    const rows = [usage, ...example.map(g => g.replace('`mailgun_ci`', '`' + database + '`'))]
    assertExactCiGrants(rows, principal, database)
    expect(() => assertExactCiGrants(rows, principal, 'another_schema')).toThrow()
    expect(() => assertExactCiGrants([...rows, `GRANT SELECT ON ${database}.SystemMails TO ${quoted}`], principal, database)).toThrow()
})

test('published DBA checksums match the actual reviewed SQL bytes', () => {
    const bytes = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url))
    const digest = (path: string) => createHash('sha256').update(bytes(path)).digest('hex')
    const template = digest('ops/retention/mysql-user.sql')
    expect(bytes('ops/retention/provision-db.py').toString()).toContain(`TEMPLATE_SHA = '${template}'`)
    expect(bytes('ops/retention/install-database.md').toString()).toContain('[[ ${template_sum%% *} == ' + template + ' ]]')
    const migration = '20261209120000_add_newsletter_retention_large_journal'
    const promotion = bytes('ops/retention/journal-promotion.md').toString()
    const pinned = promotion.match(/^printf '%s  %s\\n' ([a-f0-9]{64}) "\$file" \| sha256sum --check --strict - \|\| exit 1$/m)
    expect(pinned?.[1]).toBe(digest(`prisma/migrations/${migration}/migration.sql`))
    expect(promotion).toContain(`prisma migrate resolve --applied ${migration}`)
})

test('existing-account DBA delta grants and revokes only the three journal rights', () => {
    const promotion = readFileSync(new URL('../../ops/retention/journal-promotion.md', import.meta.url), 'utf8')
    const grant = "GRANT SELECT, INSERT, UPDATE ON `PROXY_SCHEMA`.`NewsletterRetentionLargeJournal` TO 'newsletter_retention'@'127.0.0.1';"
    expect(promotion.match(/^GRANT .*;$/gm)).toEqual([grant])
    expect(promotion.match(/^REVOKE .*;$/gm)).toEqual([grant.replace('GRANT ', 'REVOKE ').replace(' TO ', ' FROM ')])
})

const onJournal = (grant: string) => grant.includes('`NewsletterRetentionLargeJournal`')

test.each(['SELECT, INSERT, UPDATE, DELETE', 'ALL PRIVILEGES', 'SELECT, INSERT', 'SELECT, UPDATE', 'INSERT, UPDATE'])(
    'rejects non-exact journal rights: %s', rights => {
        expect(() => assertExactCiGrants([usage, ...example.map(g => onJournal(g) ? g.replace('SELECT, INSERT, UPDATE', rights) : g)], principal)).toThrow()
    },
)

test.each([
    [usage, ...example.filter(g => !onJournal(g))],
    [...example, usage.replace('USAGE', 'PROCESS')], [...example, `${usage} WITH GRANT OPTION`],
    [usage, ...example, `GRANT SELECT ON mailgun_ci.* TO ${quoted}`],
    [usage, ...example, `GRANT 'extra_role' TO ${quoted}`],
    [usage, ...example.map(g => g.replace('(`id`, `messageId`)', '(`id`, `messageId`, `contents`)'))],
    [usage, ...example.map(g => `${g} WITH GRANT OPTION`)],
].map(grants => ({ grants })))('fails closed on excess scope or delegation %#', ({ grants }) => {
    expect(() => assertExactCiGrants(grants, principal)).toThrow()
})
