// the host agent: one process per machine, next to (not inside) its game clusters.
//   public :AGENT_PORT (behind the cloudflare tunnel): GET /g/:id/stream, POST /g/:id/bind, POST /g/:id/clear
//   internal 127.0.0.1:WEBHOOK_PORT (https, called by the clusters' API servers): POST /webhook/:id
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { serve } from '@hono/node-server'
import { CoreV1Api } from '@kubernetes/client-node'
import type { StreamEvent } from '@podoku/protocol/events'
import { aDigit, cellName } from '@podoku/protocol/sudoku'
import { type Context, Hono } from 'hono'
import { cors } from 'hono/cors'
import { createMiddleware } from 'hono/factory'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { sweepClusters } from './cluster.ts'
import { connectLobby } from './lobby.ts'
import { NAMESPACE } from './operator.ts'
import { createPool, type Game } from './pool.ts'
import { review, webhookTls } from './webhook.ts'

// defaults are for local dev; on a host they come from /etc/podoku/agent.env (infra/hosts.ts)
const env = z
    .object({
        HOST_ID: z.string().default('h1'),
        HOST_URL: z.url().default('http://localhost:8080'),
        LOBBY_URL: z.string().default('ws://localhost:8787'),
        LOBBY_CERT: z.string().optional(),
        LOBBY_KEY: z.string().optional(),
        AGENT_PORT: z.coerce.number().default(8080),
        WEBHOOK_PORT: z.coerce.number().default(8443),
        WARM: z.coerce.number().default(2),
        MAX_GAMES: z.coerce.number().default(10),
        WEB_ORIGIN: z.string().default('http://localhost:5173'),
    })
    .parse(process.env)

await sweepClusters()
const tls = await webhookTls()
const pool = createPool({
    warm: env.WARM,
    maxGames: env.MAX_GAMES,
    webhook: {
        url: (name) => `https://127.0.0.1:${env.WEBHOOK_PORT}/webhook/${name}`,
        caBundle: Buffer.from(tls.cert).toString('base64'),
    },
})

const internal = new Hono()
internal.post('/webhook/:id', async (c) =>
    c.json(review({ body: await c.req.json(), game: pool.get(c.req.param('id')) })),
)
serve({
    fetch: internal.fetch,
    hostname: '127.0.0.1',
    port: env.WEBHOOK_PORT,
    createServer,
    serverOptions: { key: tls.key, cert: tls.cert },
})

const Move = z.object({ cell: z.number().int().min(0).max(80), digit: z.number().int().min(1).max(9) })
const Clear = z.object({ cell: z.number().int().min(0).max(80) })

const app = new Hono<{ Variables: { game: Game } }>()
app.use('/g/*', cors({ origin: env.WEB_ORIGIN, allowHeaders: ['Authorization', 'Content-Type'] }))
app.get('/healthz', (c) => c.text('ok'))

app.use('/g/:id/*', async (c, next) => {
    const game = pool.get(c.req.param('id') ?? '')
    if (!game) return c.text('no such game (it may have ended)', 404)
    c.set('game', game)
    await next()
})

// public: anyone can spectate a game, but only its own events reach them
app.get('/g/:id/stream', (c) => {
    const { board } = c.get('game')
    return streamSSE(c, async (stream) => {
        // writes queue in order; the snapshot and the subscription happen in the same tick, so no event falls between
        let queue = Promise.resolve()
        const write = (event: StreamEvent) => {
            queue = queue.then(() => stream.writeSSE({ data: JSON.stringify(event) }))
        }
        write(board.snapshot())
        const done = new Promise<void>((resolve) => {
            const unsubscribe = board.subscribe((event) => {
                write(event)
                if (event.type === 'ended') resolve()
            })
            stream.onAbort(() => {
                unsubscribe()
                resolve()
            })
        })
        // cloudflare drops connections idle for 100s
        const ping = setInterval(() => {
            queue = queue.then(() => stream.writeSSE({ event: 'ping', data: '' }))
        }, 20_000)
        await done
        clearInterval(ping)
        await queue
    })
})

// moves need the player token the lease handed out
const playerOnly = createMiddleware<{ Variables: { game: Game } }>(async (c, next) => {
    const token = c.req.header('authorization')?.replace(/^Bearer /, '') ?? ''
    const { id, mode } = c.get('game')
    if (!pool.tokenOk({ gameId: id, token })) return c.text('not your game', 403)
    if (mode !== 'play') return c.text('the operator is playing this one', 409)
    await next()
})
app.use('/g/:id/bind', playerOnly)
app.use('/g/:id/clear', playerOnly)

// the same call the scheduler makes: bind pod d<digit>-r<row> to node cell-<row><col>. the webhook referees it.
app.post('/g/:id/bind', async (c) => {
    const { cluster, board } = c.get('game')
    const move = Move.safeParse(await c.req.json())
    if (!move.success) return c.text(z.prettifyError(move.error), 400)
    const { cell, digit } = move.data
    const row = Math.floor(cell / 9)
    const name = `d${digit}-r${row}`
    const pod = board.pod(name)
    if (!pod || pod.metadata?.deletionTimestamp) return c.text(`${name} is on its way back, try again`, 409)
    if (pod.spec?.nodeName) return c.text(`there's already ${aDigit(digit)} in row ${row + 1}`, 409)

    const core = cluster.kc.makeApiClient(CoreV1Api)
    return kubeCall({
        c,
        call: () =>
            core.createNamespacedPodBinding({
                name,
                namespace: NAMESPACE,
                body: { metadata: { name }, target: { apiVersion: 'v1', kind: 'Node', name: cellName(cell) } },
            }),
    })
})

// undo: evict whatever sits in the cell. the operator recreates the pod so it can be placed again.
app.post('/g/:id/clear', async (c) => {
    const { cluster, board } = c.get('game')
    const clear = Clear.safeParse(await c.req.json())
    if (!clear.success) return c.text(z.prettifyError(clear.error), 400)
    const node = cellName(clear.data.cell)
    const pod = board.pods().find((p) => p.spec?.nodeName === node && !p.metadata?.deletionTimestamp)
    if (!pod?.metadata?.name) return c.text('that cell is empty', 409)
    if (pod.metadata.labels?.given === '1') return c.text("that's a clue", 409)

    const { name } = pod.metadata
    const core = cluster.kc.makeApiClient(CoreV1Api)
    return kubeCall({
        c,
        call: () =>
            core.createNamespacedPodEviction({
                name,
                namespace: NAMESPACE,
                body: { metadata: { name, namespace: NAMESPACE } },
            }),
    })
})

// passes the API server's verdict (e.g. the webhook's denial) straight through to the player
async function kubeCall({ c, call }: { c: Context; call: () => Promise<unknown> }) {
    try {
        await call()
        return c.body(null, 204)
    } catch (err) {
        const { code, body } = err as { code?: number; body?: string }
        const message = (() => {
            try {
                return (JSON.parse(body ?? '') as { message?: string }).message
            } catch {
                return undefined
            }
        })()
        return c.text(message ?? String(err), code === 403 || code === 409 ? code : 500)
    }
}

serve({ fetch: app.fetch, port: env.AGENT_PORT })
console.log(`agent ${env.HOST_ID}: public :${env.AGENT_PORT}, webhook 127.0.0.1:${env.WEBHOOK_PORT}`)

connectLobby({
    url: env.LOBBY_URL,
    hostId: env.HOST_ID,
    hostUrl: env.HOST_URL,
    tls:
        env.LOBBY_CERT && env.LOBBY_KEY
            ? { cert: readFileSync(env.LOBBY_CERT, 'utf8'), key: readFileSync(env.LOBBY_KEY, 'utf8') }
            : undefined,
    pool,
})
void pool.fill()

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
        console.log('shutting down: deleting clusters')
        void pool.dispose().finally(() => process.exit(0))
    })
}
