import { expect, test } from 'vitest'
import { singleCampaignCiTarget } from './single-campaign-ci-target'

// Pure target validation; this suite has no database client or connection.
const url = 'mysql://ci:synthetic@127.0.0.1:3306/mailgun_ci'
const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RETENTION_SINGLE_CAMPAIGN_DB_CI: '1', GITHUB_JOB: 'mysql', DATABASE_URL: url }

test.each(['mysql', 'mariadb'])('permits only the fixed fixture in the %s job', engine => {
    expect(singleCampaignCiTarget({ ...env, GITHUB_JOB: engine })).toMatchObject({ engine, connection: { database: 'mailgun_ci', host: '127.0.0.1', user: 'ci' } })
})

test.each([
    ['single-campaign-mysql84', 'mysql', '8.4.7'], ['mysql', 'mysql', '8.0.45'], ['mariadb', 'mariadb', '11.4.8-MariaDB'],
])('%s binds both provisioner and test clients to its own server version', (job, engine, version) => {
    const target = singleCampaignCiTarget({ ...env, GITHUB_JOB: job })
    expect(target.engine).toBe(engine)
    for (const candidate of ['8.0.45', '8.4.7', '8.4.70', '8.4.8', '11.4.8-MariaDB']) {
        expect(target.versionPattern.test(candidate)).toBe(candidate === version)
    }
})

test.each([
    { GITHUB_ACTIONS: undefined }, { RUNNER_ENVIRONMENT: 'self-hosted' }, { RETENTION_SINGLE_CAMPAIGN_DB_CI: undefined }, { GITHUB_JOB: 'quality' },
    { DATABASE_URL: 'not a URL' }, { DATABASE_URL: url.replace('127.0.0.1', 'other.invalid') }, { DATABASE_URL: url.replace('mailgun_ci', 'other') },
    { DATABASE_URL: url.replace('3306', '3307') }, { DATABASE_URL: url.replace('//ci:', '//root:') }, { DATABASE_URL: `${url}?socketPath=/not-allowed` },
])('refuses unsafe CI configuration %# before client construction', override => {
    expect(() => singleCampaignCiTarget({ ...env, ...override })).toThrow(/requires the explicit hosted CI database job|refusing non-fixture database target/)
})
