// the agent's one connection to the lobby: an outbound websocket to <LOBBY_URL>/host?id=<hostId>, authenticated with
// the host's client certificate (node's built-in WebSocket can't present one, hence `ws`). the lobby pushes leases
// down it; the agent reports capacity every 5s and its games every second.
import { type HostMessage, type LeaseReply, LobbyMessage, type Mode } from '@podoku/protocol/host'
import WebSocket from 'ws'
import type { createPool } from './pool.ts'

export function connectLobby(opts: {
    url: string
    hostId: string
    hostUrl: string
    tls: { cert: string; key: string } | undefined
    pool: ReturnType<typeof createPool>
}) {
    const { pool } = opts
    let backoff = 1_000

    const connect = () => {
        const ws = new WebSocket(`${opts.url}/host?id=${opts.hostId}`, opts.tls)
        const send = (msg: HostMessage) => ws.send(JSON.stringify(msg))
        const heartbeat = () => send({ type: 'heartbeat', ...pool.stats() })
        const timers: NodeJS.Timeout[] = []

        ws.on('open', () => {
            console.log('lobby: connected')
            backoff = 1_000
            send({ type: 'hello', url: opts.hostUrl, version: process.env.npm_package_version ?? 'dev' })
            heartbeat()
            timers.push(setInterval(heartbeat, 5_000))
            timers.push(setInterval(() => send({ type: 'games', games: pool.summaries() }), 1_000))
        })

        ws.on('message', (raw) => {
            const msg = LobbyMessage.parse(JSON.parse(String(raw)))
            switch (msg.type) {
                case 'lease':
                    void lease(msg).then(send)
                    return
                case 'drain':
                    pool.drain()
                    heartbeat()
                    return
                default:
                    msg satisfies never
            }
        })

        ws.on('error', (err) => console.error('lobby:', err.message))
        ws.on('close', (code, reason) => {
            for (const timer of timers) clearInterval(timer)
            console.log(`lobby: closed ${code} ${reason}, retrying in ${backoff / 1000}s`)
            setTimeout(connect, backoff)
            backoff = Math.min(backoff * 2, 30_000)
        })
    }

    const lease = async ({
        requestId,
        puzzle,
        mode,
    }: {
        requestId: string
        puzzle: string
        mode: Mode
    }): Promise<LeaseReply> => {
        const reply = await pool.lease({ requestId, puzzle, mode })
        console.log(`lobby: lease ${requestId} → ${reply.type}`)
        return reply
    }

    connect()
}
