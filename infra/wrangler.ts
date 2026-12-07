import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// wrangler only bundles; wrangler.toml stays the source of truth for local dev, so prod reads it and can't drift
export function wranglerBundle(pkg: string) {
    const dir = new URL(`../${pkg}/`, import.meta.url).pathname
    execSync('pnpm build', { cwd: dir, stdio: 'inherit' })

    const compatibilityDate = readFileSync(`${dir}wrangler.toml`, 'utf8').match(/^compatibility_date = "(.+)"$/m)?.[1]
    if (!compatibilityDate) throw new Error(`compatibility_date missing from ${pkg}/wrangler.toml`)

    return { content: readFileSync(`${dir}dist/worker.js`, 'utf8'), compatibilityDate }
}
