// No dotenv or database imports: decide whether to run before making any client.
export function singleCampaignCiTarget(env: Readonly<Record<string, string | undefined>>) {
    const engine = env.GITHUB_JOB
    if (env.RETENTION_SINGLE_CAMPAIGN_DB_CI !== '1' || env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted'
        || (engine !== 'mysql' && engine !== 'mariadb')) throw new Error('requires the explicit hosted CI database job')
    const url = URL.canParse(env.DATABASE_URL ?? '') ? new URL(env.DATABASE_URL!) : null
    if (!url || url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' || url.port !== '3306' || url.pathname !== '/mailgun_ci'
        || url.username !== 'ci' || !url.password || url.search || url.hash) throw new Error('refusing non-fixture database target')
    // Never forward a URL or accept adapter options from the environment.
    return { engine, connection: { host: '127.0.0.1', port: 3306, database: 'mailgun_ci', user: 'ci',
        password: decodeURIComponent(url.password), timezone: 'Z', connectionLimit: 1, connectTimeout: 5000, acquireTimeout: 5000 } }
}
