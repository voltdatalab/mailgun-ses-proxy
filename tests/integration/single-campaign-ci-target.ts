// No dotenv or database imports: decide whether to run before making any client.
export function singleCampaignCiTarget(env: Readonly<Record<string, string | undefined>>) {
    const job = env.GITHUB_JOB
    if (env.RETENTION_SINGLE_CAMPAIGN_DB_CI !== '1' || env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted'
        || (job !== 'mysql' && job !== 'mariadb' && job !== 'single-campaign-mysql84')) throw new Error('requires the explicit hosted CI database job')
    const engine = job === 'mariadb' ? 'mariadb' : 'mysql'
    const versionPattern = job === 'single-campaign-mysql84' ? /^8\.4\.7$/ : job === 'mysql' ? /^8\.0\./ : /^11\.4\..*MariaDB/i
    const url = URL.canParse(env.DATABASE_URL ?? '') ? new URL(env.DATABASE_URL!) : null
    if (!url || url.protocol !== 'mysql:' || url.hostname !== '127.0.0.1' || url.port !== '3306' || url.pathname !== '/mailgun_ci'
        || url.username !== 'ci' || !url.password || url.search || url.hash) throw new Error('refusing non-fixture database target')
    const collation = job === 'single-campaign-mysql84' ? env.RETENTION_CI_COLLATION : undefined
    if (job === 'single-campaign-mysql84' && !['utf8mb4_0900_ai_ci', 'utf8mb4_unicode_ci', 'latin1_swedish_ci'].includes(collation ?? '')) {
        throw new Error('requires a fixed MySQL 8.4.7 fixture collation')
    }
    // Never forward a URL or accept arbitrary adapter options from the environment.
    return { engine, versionPattern, connection: { host: '127.0.0.1', port: 3306, database: 'mailgun_ci', user: 'ci',
        ...(collation ? { collation } : {}), password: decodeURIComponent(url.password), timezone: 'Z', connectionLimit: 1, connectTimeout: 5000, acquireTimeout: 5000 } }
}
