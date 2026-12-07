import { env } from 'cloudflare:workers'
import { zValidator } from '@hono/zod-validator'
import { PlayRequest } from '@podoku/protocol/api'
import { Hono } from 'hono'
import { z } from 'zod'

export { Lobby } from './lobby-do.ts'

const app = new Hono()
const lobby = () => env.LOBBY.getByName('singleton')

// hosts / hetzner machines authenticate with mTLS: a client cert from cloudflare's managed CA
// whose CN is the host id
app.get('/host', async (c) => {
    if (env.DEV_SKIP_MTLS !== 'true' && !certIsFor({ req: c.req.raw, hostId: c.req.query('id') })) {
        return c.text('client certificate required', 403)
    }
    if (c.req.header('upgrade') !== 'websocket') {
        return c.text('expected websocket', 426)
    }
    return lobby().fetch(c.req.raw)
})

app.post(
    '/api/play',
    zValidator('json', PlayRequest, (result, c) => {
        if (!result.success) {
            return c.text(z.prettifyError(result.error), 400)
        }
    }),
    async (c) => {
        const { puzzle, mode, turnstile } = c.req.valid('json')
        const turnstileCheck =
            env.DEV_SKIP_TURNSTILE === 'true' ||
            (await turnstileOk({ token: turnstile, ip: c.req.header('cf-connecting-ip') }))
        if (!turnstileCheck) {
            return c.text('turnstile failed', 403)
        }

        return c.json(await lobby().play({ puzzle, mode }))
    },
)

app.get('/api/live', async (c) => c.json(await lobby().live()))

export default app

function certIsFor({ req, hostId }: { req: Request; hostId: string | undefined }): boolean {
    const auth = (req.cf as IncomingRequestCfProperties | undefined)?.tlsClientAuth
    if (auth?.certVerified !== 'SUCCESS' || auth.certRevoked !== '0') {
        return false
    }
    return hostId !== undefined && auth.certSubjectDNRFC2253 === `CN=${hostId}`
}

async function turnstileOk(params: { token: string; ip: string | undefined }): Promise<boolean> {
    const { token, ip } = params
    const form = new FormData()
    form.append('secret', env.TURNSTILE_SECRET)
    form.append('response', token)
    if (ip) {
        form.append('remoteip', ip)
    }

    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form })
    return z.object({ success: z.boolean() }).parse(await res.json()).success
}
