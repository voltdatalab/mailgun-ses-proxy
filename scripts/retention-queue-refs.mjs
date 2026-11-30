function check(ok) { if (!ok) throw new Error('queue_config_invalid') }
export const roles = {
    newsletter: 'NEWSLETTER_QUEUE', newsletterNotifications: 'NEWSLETTER_NOTIFICATION_QUEUE',
    transactionalNotifications: 'TRANSACTIONAL_NOTIFICATION_QUEUE',
}
// Production uses regional HTTPS queue URLs. Resolve the DLQ only from the
// returned RedrivePolicy, never from a suffix. Pin both responses to QueueArn.
function queueRef(region, account, name) {
    check(/^\d{12}$/.test(account) && typeof name === 'string' && /^[\w-]+(?:\.fifo)?$/.test(name) && name.length <= 80)
    const partition = region.startsWith('cn-') ? 'aws-cn' : region.startsWith('us-gov-') ? 'aws-us-gov' : 'aws'
    const host = `sqs.${region}.amazonaws.com${partition === 'aws-cn' ? '.cn' : ''}`
    return { url: `https://${host}/${account}/${name}`, arn: `arn:${partition}:sqs:${region}:${account}:${name}`, account }
}
function fromUrl(region, url) {
    const u = new URL(url), [, account, name] = u.pathname.split('/')
    const q = queueRef(region, account, name); check(q.url === url); return q
}
export function fromPolicy(region, account, policy) {
    const arn = JSON.parse(policy).deadLetterTargetArn
    const q = queueRef(region, account, arn.split(':').at(-1)); check(q.arn === arn); return q
}

export function mainQueues(env) {
    const region = env.AWS_REGION
    check(typeof region === 'string' && /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region))
    check(env.SQS_REGION === undefined || env.SQS_REGION === region)
    const mains = Object.fromEntries(Object.entries(roles).map(([k,key]) => [k, fromUrl(region, env[key])]))
    const queues = Object.values(mains)
    check(new Set(queues.map(q => q.arn)).size === 3 && new Set(queues.map(q => q.account)).size === 1)
    return { region, mains }
}
