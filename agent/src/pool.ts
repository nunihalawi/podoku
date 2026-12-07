// warm clusters and running games. a lease turns a warm cluster into a game by creating its Sudoku; the game ends
// when it's solved (after a minute to look at it), at the 10-minute TTL, after a minute with nobody watching, or on
// any error. every ending deletes the cluster.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { CustomObjectsApi } from '@kubernetes/client-node'
import type { GameEnd } from '@podoku/protocol/events'
import type { GameSummary, LeaseReply, Mode } from '@podoku/protocol/host'
import { bootCluster, type Cluster, deleteCluster } from './cluster.ts'
import { operate, SUDOKU } from './operator.ts'
import { type Board, watchGame } from './stream.ts'

const TTL_MS = 15 * 60_000
const IDLE_MS = 60_000
const SOLVED_LINGER_MS = 60_000

export type Game = { id: string; mode: Mode; cluster: Cluster; board: Board; end: (reason: GameEnd) => Promise<void> }

// games die with the agent, so a per-process secret is enough to sign their player tokens
const secret = randomBytes(32)
const tokenFor = (gameId: string) => createHmac('sha256', secret).update(gameId).digest('base64url')

export function createPool(opts: {
    warm: number
    maxGames: number
    webhook: { url: (name: string) => string; caBundle: string }
}) {
    const warm: Cluster[] = []
    const games = new Map<string, Game>()
    let booting = false
    let draining = false

    // one boot at a time: kwokctl picks free ports per cluster, and parallel creates can pick the same ones
    async function fill() {
        if (booting) return
        booting = true
        try {
            while (!draining && warm.length < opts.warm && warm.length + games.size < opts.maxGames) {
                try {
                    warm.push(await bootCluster(opts.webhook))
                    console.log(`warm: ${warm.length}/${opts.warm}`)
                } catch (err) {
                    console.error('cluster boot failed:', err)
                    await sleep(5_000)
                }
            }
        } finally {
            booting = false
        }
    }

    async function lease({
        requestId,
        puzzle,
        mode,
    }: {
        requestId: string
        puzzle: string
        mode: Mode
    }): Promise<LeaseReply> {
        if (draining) return { type: 'lease_refused', requestId, reason: 'draining' }
        const cluster = warm.shift()
        if (!cluster) return { type: 'lease_refused', requestId, reason: 'no_warm' }
        void fill()
        try {
            const game = await start({ cluster, puzzle, mode })
            return { type: 'leased', requestId, gameId: game.id, token: tokenFor(game.id) }
        } catch (err) {
            console.error(`lease on ${cluster.name} failed:`, err)
            await deleteCluster(cluster.name)
            return { type: 'lease_refused', requestId, reason: 'error' }
        }
    }

    async function start({ cluster, puzzle, mode }: { cluster: Cluster; puzzle: string; mode: Mode }): Promise<Game> {
        const id = cluster.name
        await cluster.kc.makeApiClient(CustomObjectsApi).createNamespacedCustomObject({
            ...SUDOKU,
            body: {
                apiVersion: 'podoku.dev/v1',
                kind: 'Sudoku',
                metadata: { name: SUDOKU.name },
                spec: { puzzle, mode },
            },
        })
        const board = await watchGame({ kc: cluster.kc, game: { gameId: id, mode, puzzle, startedAt: Date.now() } })
        const abort = new AbortController()
        const timers: NodeJS.Timeout[] = []

        let ended = false
        const end = async (reason: GameEnd) => {
            if (ended) return
            ended = true
            console.log(`${id}: ended (${reason})`)
            for (const timer of timers) clearTimeout(timer)
            abort.abort()
            games.delete(id)
            await board.end(reason)
            await deleteCluster(id)
            void fill()
        }

        const game: Game = { id, mode, cluster, board, end }
        games.set(id, game)
        console.log(`${id}: ${mode} game started`)

        operate({ kc: cluster.kc, signal: abort.signal }).then(
            () => timers.push(setTimeout(() => void end('solved'), SOLVED_LINGER_MS)),
            (err) => {
                if (abort.signal.aborted) return
                console.error(`${id}: operator failed:`, err)
                void end('error')
            },
        )
        timers.push(setTimeout(() => void end('expired'), TTL_MS))
        let lastWatched = Date.now()
        timers.push(
            setInterval(() => {
                if (board.viewers() > 0) lastWatched = Date.now()
                else if (Date.now() - lastWatched > IDLE_MS) void end('abandoned')
            }, 5_000),
        )
        return game
    }

    return {
        fill,
        lease,
        get: (id: string) => games.get(id),
        tokenOk({ gameId, token }: { gameId: string; token: string }) {
            const want = Buffer.from(tokenFor(gameId))
            const got = Buffer.from(token)
            return got.length === want.length && timingSafeEqual(got, want)
        },
        stats: () => ({ warm: warm.length, leased: games.size, capacity: opts.maxGames, draining }),
        summaries: (): GameSummary[] => [...games.values()].map((game) => game.board.summary()),
        drain() {
            draining = true
        },
        async dispose() {
            draining = true
            await Promise.all([
                ...[...games.values()].map((game) => game.end('expired')),
                ...warm.splice(0).map((cluster) => deleteCluster(cluster.name)),
            ])
        },
    }
}
