import { spawnSync } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { assertMappedScratchAncestry } from './retention-ci-scratch.mjs'

// The reviewed C publisher is a native glibc executable needing only libc.
// Inspect ELF metadata as data: never ask ldd/the dynamic loader to map it.
// Ubuntu has a /lib64 interpreter alias but multiarch libc; other glibc
// installations put both directly in /lib64. Keep the ELF's interpreter name.
const systemLibDir = /^\/(?:usr\/)?lib(?:64)?(?:\/[a-z0-9_]+-linux-gnu(?:eabihf)?)?$/
const loaderName = /^ld-linux[\w-]*\.so\.\d+$/

export function legacyInterpreter(metadata) {
    const interp = [...metadata.matchAll(/^\s*\[Requesting program interpreter: ([^\]\s]+)\]$/gm)].map(match => match[1])
    const needed = [...metadata.matchAll(/\(NEEDED\)([^\n]*)/g)].map(match => match[1].trim())
    if (interp.length !== 1 || !systemLibDir.test(dirname(interp[0])) || !loaderName.test(basename(interp[0])) ||
        join(dirname(interp[0]), basename(interp[0])) !== interp[0] ||
        needed.length !== 1 || needed[0] !== 'Shared library: [libc.so.6]' || /\((RPATH|RUNPATH|AUDIT|DEPAUDIT|FILTER|AUXILIARY)\)/.test(metadata)) {
        throw new Error('unexpected legacy fixture interpreter or dependencies')
    }
    return interp[0]
}

export async function legacyFixtureLibraries(helper) {
    const result = spawnSync('/usr/bin/readelf', ['-Wld', '--', helper], { encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 5000 })
    if (result.error || result.signal || result.status !== 0 || result.stderr) {
        throw new Error(`legacy fixture ELF inspection failed: ${result.error?.code ?? result.signal ?? result.status}: ${result.stderr?.slice(0, 300)}`)
    }
    return resolveLegacyLibraries(result.stdout)
}

export async function resolveLegacyLibraries(metadata, fs = { realpath, lstat }) {
    const interpreter = legacyInterpreter(metadata)
    const loader = await fs.realpath(interpreter)
    if (!systemLibDir.test(dirname(loader)) || !(loaderName.test(basename(loader)) || /^ld-[\d.]+\.so$/.test(basename(loader)))) throw new Error('unexpected system loader target')
    const libc = join(dirname(loader), 'libc.so.6')
    const libcTarget = await fs.realpath(libc)
    if (dirname(libcTarget) !== dirname(loader) || !/^(?:libc\.so\.6|libc-[\d.]+\.so)$/.test(basename(libcTarget))) throw new Error('unexpected system libc target')
    const files = [[loader, interpreter], [libcTarget, libc]]
    await assertMappedScratchAncestry(dirname(loader), fs.lstat)
    for (const [source] of files) {
        const info = await fs.lstat(source)
        if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022)) throw new Error('untrusted legacy fixture library')
    }
    return files
}