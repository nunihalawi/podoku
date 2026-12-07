// agent ↔ lobby, over the agent's outbound websocket: wss://lobby.podoku.dev/host?id=<hostId>
import { z } from 'zod'

// watch: the operator solves it. play: the operator stays off and the player places every digit.
export const Mode = z.enum(['watch', 'play'])
export type Mode = z.infer<typeof Mode>

export const GameSummary = z.object({
    gameId: z.string(),
    filled: z.number().int(),
    evictions: z.number().int(),
    startedAt: z.number(),
    solved: z.boolean(),
})
export type GameSummary = z.infer<typeof GameSummary>

export const HostMessage = z.discriminatedUnion('type', [
    z.object({ type: z.literal('hello'), url: z.url(), version: z.string() }),
    z.object({
        type: z.literal('heartbeat'),
        warm: z.number().int(),
        leased: z.number().int(),
        capacity: z.number().int(),
        draining: z.boolean(),
    }),
    z.object({ type: z.literal('leased'), requestId: z.string(), gameId: z.string(), token: z.string() }),
    z.object({
        type: z.literal('lease_refused'),
        requestId: z.string(),
        reason: z.enum(['no_warm', 'draining', 'timeout', 'error']),
    }),
    z.object({ type: z.literal('games'), games: z.array(GameSummary) }),
])
export type HostMessage = z.infer<typeof HostMessage>

export type LeaseReply = Extract<HostMessage, { type: 'leased' | 'lease_refused' }>

export const LobbyMessage = z.discriminatedUnion('type', [
    z.object({ type: z.literal('lease'), requestId: z.string(), puzzle: z.string(), mode: Mode }),
    z.object({ type: z.literal('drain') }),
])
export type LobbyMessage = z.infer<typeof LobbyMessage>
