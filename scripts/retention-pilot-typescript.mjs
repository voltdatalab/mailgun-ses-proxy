// Scoped adapter for the pinned Node 22.23.2 runtime. Source TypeScript
// refers to emitted .js names; the operational release ships source, not dist.
// Only these reviewed module URLs resolve differently, never a caller's path.
import { registerHooks } from 'node:module'
const base = new URL('../service/',import.meta.url)
const urls = new Map(['large-pilot','large-snapshot','large-executor','large-journal','large-absence','large-plan','large-residual','large-proof','campaign-claim','ghost-snapshot']
    .map(name => [new URL(`newsletter-retention-${name}.js`,base).href,new URL(`newsletter-retention-${name}.ts`,base).href]))
urls.set(new URL('./retention-pilot-manifest.js',import.meta.url).href,new URL('./retention-pilot-manifest.ts',import.meta.url).href)
urls.set(new URL('./retention-pilot-preseal.js',import.meta.url).href,new URL('./retention-pilot-preseal.ts',import.meta.url).href)
registerHooks({resolve(specifier,ctx,next) {
    if (specifier.startsWith('.') && ctx.parentURL?.startsWith('file:')) {
        const source = urls.get(new URL(specifier,ctx.parentURL).href)
        if (source) return next(source,ctx)
    }
    return next(specifier,ctx)
}})
