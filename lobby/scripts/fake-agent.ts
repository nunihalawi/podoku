// pretends to be a host agent so the lobby can be tested without a real host.
// usage: node lobby/scripts/fake-agent.ts [hostId] [warm]
import { type GameSummary, type HostMessage, LobbyMessage } from '@podoku/protocol/host'

const hostId = process.argv[2] ?? 'h1'
let warm = Number(process.argv[3] ?? 3)
const games: GameSummary[] = []
const lobby = process.env.LOBBY_URL ?? 'ws://localhost:8787'

// no client cert: only works against `wrangler dev`, where .dev.vars sets DEV_SKIP_MTLS
const ws = new WebSocket(`${lobby}/host?id=${hostId}`)
const send = (msg: HostMessage) => ws.send(JSON.stringify(msg))
const heartbeat = () =>
    send({ type: 'heartbeat', warm, leased: games.length, capacity: warm + games.length, draining: false })

ws.onopen = () => {
    console.log(`${hostId}: connected`)
    send({ type: 'hello', url: `https://${hostId}.podoku.dev`, version: 'fake' })
    heartbeat()
    setInterval(heartbeat, 5_000)
    setInterval(() => {
        for (const game of games) game.filled = Math.min(81, game.filled + 1)
        send({ type: 'games', games })
    }, 1_000)
}

ws.onmessage = (e) => {
    const msg = LobbyMessage.parse(JSON.parse(String(e.data)))
    console.log(`${hostId}: ←`, msg)
    if (msg.type !== 'lease') return
    if (warm === 0) return send({ type: 'lease_refused', requestId: msg.requestId, reason: 'no_warm' })
    warm--
    const gameId = `${hostId}-${crypto.randomUUID().slice(0, 4)}`
    games.push({ gameId, filled: 0, evictions: 0, startedAt: Date.now(), solved: false })
    send({ type: 'leased', requestId: msg.requestId, gameId, token: 'fake-token' })
}

ws.onclose = (e) => {
    console.log(`${hostId}: closed ${e.code} ${e.reason}`)
    process.exit(1)
}
