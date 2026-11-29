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

test.each([
    [...example, usage.replace('USAGE', 'PROCESS')], [...example, `${usage} WITH GRANT OPTION`],
    [usage, ...example, `GRANT SELECT ON mailgun_ci.* TO ${quoted}`],
    [usage, ...example, `GRANT 'extra_role' TO ${quoted}`],
    [usage, ...example.map(g => g.replace('(`id`, `messageId`)', '(`id`, `messageId`, `contents`)'))],
    [usage, ...example.map(g => `${g} WITH GRANT OPTION`)],
].map(grants => ({ grants })))('fails closed on excess scope or delegation %#', ({ grants }) => {
    expect(() => assertExactCiGrants(grants, principal)).toThrow()
})
