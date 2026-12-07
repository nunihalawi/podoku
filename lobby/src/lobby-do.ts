import { DurableObject } from 'cloudflare:workers'
import type { LiveResponse, PlayResponse, RecentGame } from '@podoku/protocol/api'
import { type GameSummary, HostMessage, type LeaseReply, type LobbyMessage, type Mode } from '@podoku/protocol/host'

const HOST_TIMEOUT_MS = 15_000
const LEASE_TIMEOUT_MS = 2_000
const LIVE_GAMES = 20
const RECENT_GAMES = 20

// stored as the socket's attachment: survives hibernation, disappears with the connection (2KB cap)
type Host = {
    id: string
    url: string
    version: string
    warm: number
    leased: number
    capacity: number
    draining: boolean
    lastSeen: number
}

type MessageOf = { [M in HostMessage as M['type']]: M }
type Handlers = { [K in keyof MessageOf]: (args: { ws: WebSocket; msg: MessageOf[K] }) => void }

export class Lobby extends DurableObject<Env> {
    // only awaited while a play request is in flight, so the DO can't hibernate and lose it
    private pending = new Map<string, (reply: LeaseReply) => void>()

    private handlers: Handlers = {
        hello: ({ ws, msg: { url, version } }) => this.update({ ws, patch: { url, version } }),
        heartbeat: ({ ws, msg: { warm, leased, capacity, draining } }) =>
            this.update({ ws, patch: { warm, leased, capacity, draining } }),
        games: ({ ws, msg: { games } }) => this.report({ hostId: hostOf(ws).id, games }),
        leased: ({ msg }) => this.pending.get(msg.requestId)?.(msg),
        lease_refused: ({ msg }) => this.pending.get(msg.requestId)?.(msg),
    }

    // host websocket upgrade; the worker has already checked the host token
    override async fetch(req: Request): Promise<Response> {
        const id = new URL(req.url).searchParams.get('id')
        if (!id) return new Response('missing ?id=', { status: 400 })

        for (const old of this.ctx.getWebSockets(id)) old.close(1012, 'replaced by a newer connection')

        const { 0: client, 1: server } = new WebSocketPair()
        this.ctx.acceptWebSocket(server, [id])
        server.serializeAttachment({
            id,
            url: '',
            version: '',
            warm: 0,
            leased: 0,
            capacity: 0,
            draining: false,
            lastSeen: Date.now(),
        } satisfies Host)

        return new Response(null, { status: 101, webSocket: client })
    }

    override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
        const msg = HostMessage.parse(JSON.parse(String(raw)))
        this.update({ ws, patch: { lastSeen: Date.now() } })
        this.dispatch({ ws, type: msg.type, msg })
    }

    override async webSocketClose(ws: WebSocket) {
        const { id } = hostOf(ws)
        // a reconnect closes the old socket after the new one is open; keep the games the new one reports
        const replaced = this.ctx
            .getWebSockets(id)
            .some((other) => other !== ws && other.readyState === WebSocket.READY_STATE_OPEN)
        if (!replaced) {
            this.report({ hostId: id, games: [] })
            this.ctx.storage.kv.delete(`games:${id}`)
        }
    }

    async play({ puzzle, mode }: { puzzle: string; mode: Mode }): Promise<PlayResponse> {
        const candidates = this.aliveHosts()
            .filter(({ host }) => host.warm > 0 && !host.draining)
            .sort((a, b) => load(a.host) - load(b.host))

        for (const { ws, host } of candidates) {
            // optimistic, so concurrent plays spread out before the next heartbeat corrects it
            this.update({ ws, patch: { warm: host.warm - 1, leased: host.leased + 1 } })
            const reply = await this.lease({ ws, puzzle, mode })
            if (reply.type === 'leased') {
                return { type: 'game', url: `${host.url}/g/${reply.gameId}`, token: reply.token }
            }
        }
        return { type: 'queued' }
    }

    live(): LiveResponse {
        return {
            games: this.aliveHosts()
                .flatMap(({ host }) =>
                    (this.ctx.storage.kv.get<GameSummary[]>(`games:${host.id}`) ?? [])
                        .filter((game) => !game.solved)
                        .map((game) => ({ ...game, url: `${host.url}/g/${game.gameId}` })),
                )
                .sort((a, b) => b.startedAt - a.startedAt)
                .slice(0, LIVE_GAMES),
            recent: this.ctx.storage.kv.get<RecentGame[]>('recent') ?? [],
        }
    }

    // a game is over once it's solved (its cluster lingers 60s for viewers) or missing from its host's report
    private report({ hostId, games }: { hostId: string; games: GameSummary[] }) {
        const key = `games:${hostId}`
        const before = this.ctx.storage.kv.get<GameSummary[]>(key) ?? []
        const solvedBefore = new Set(before.filter((game) => game.solved).map((game) => game.gameId))
        const running = new Set(games.map((game) => game.gameId))
        const ended = [
            ...games.filter((game) => game.solved && !solvedBefore.has(game.gameId)),
            ...before.filter((game) => !game.solved && !running.has(game.gameId)),
        ]
        if (ended.length > 0) {
            const endedAt = Date.now()
            const recent = this.ctx.storage.kv.get<RecentGame[]>('recent') ?? []
            this.ctx.storage.kv.put(
                'recent',
                [...ended.map((game) => ({ ...game, endedAt })), ...recent].slice(0, RECENT_GAMES),
            )
        }
        this.ctx.storage.kv.put(key, games)
    }

    private dispatch<K extends keyof MessageOf>({ ws, type, msg }: { ws: WebSocket; type: K; msg: MessageOf[K] }) {
        this.handlers[type]({ ws, msg })
    }

    private update({ ws, patch }: { ws: WebSocket; patch: Partial<Host> }) {
        ws.serializeAttachment({ ...hostOf(ws), ...patch })
    }

    private aliveHosts() {
        const cutoff = Date.now() - HOST_TIMEOUT_MS
        return this.ctx
            .getWebSockets()
            .filter((ws) => ws.readyState === WebSocket.READY_STATE_OPEN)
            .map((ws) => ({ ws, host: hostOf(ws) }))
            .filter(({ host }) => host.lastSeen > cutoff)
    }

    private lease({ ws, puzzle, mode }: { ws: WebSocket; puzzle: string; mode: Mode }): Promise<LeaseReply> {
        const requestId = crypto.randomUUID()
        return new Promise((resolve) => {
            const timer = setTimeout(
                () => settle({ type: 'lease_refused', requestId, reason: 'timeout' }),
                LEASE_TIMEOUT_MS,
            )
            const settle = (reply: LeaseReply) => {
                clearTimeout(timer)
                this.pending.delete(requestId)
                resolve(reply)
            }
            this.pending.set(requestId, settle)
            send({ ws, msg: { type: 'lease', requestId, puzzle, mode } })
        })
    }
}

function hostOf(ws: WebSocket): Host {
    return ws.deserializeAttachment()
}

function load(host: Host): number {
    return host.leased / Math.max(host.capacity, 1)
}

function send({ ws, msg }: { ws: WebSocket; msg: LobbyMessage }) {
    ws.send(JSON.stringify(msg))
}
