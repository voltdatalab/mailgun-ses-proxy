import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server'
import { describe, expect, it } from 'vitest'
import { config } from '@/proxy'

const matches = (url: string) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })
const EXTENSIONS = ['css', 'js', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico']

describe('proxy matcher', () => {
    it.each(['/', '/healthcheck', '/ops/health', '/v1/send', '/stats/getNewsletterUsage', '/v3/site/messages', '/dashboard', '/dashboard/api/stats'])(
        'covers %s', url => expect(matches(url)).toBe(true))

    it.each(EXTENSIONS)('does not skip dynamic routes containing .%s', extension => {
        expect(matches(`/v3/site.${extension}/messages`)).toBe(true)
        expect(matches(`/v3/site/events/page.${extension}`)).toBe(true)
        expect(matches(`/dashboard/api/newsletters/id.${extension}`)).toBe(true)
        expect(matches(`/v3/_next/static/x.${extension}`)).toBe(true)
    })

    it('skips only Next.js build assets', () => {
        expect(matches('/_next/static/chunks/main.js')).toBe(false)
        expect(matches('/_next/staticfoo')).toBe(true)
    })
})
