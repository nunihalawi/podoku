// browser → podoku.dev/api/*
import { z } from 'zod'
import { GameSummary, Mode } from './host.ts'
import { isConsistent, parseGrid } from './sudoku.ts'

// accepts 0 or . for empty, outputs the normalized 81-digit string
export const Puzzle = z
    .string()
    .trim()
    .regex(/^[0-9.]{81}$/, 'expected 81 characters of 0-9 or .')
    .transform(parseGrid)
    .refine(isConsistent, 'givens conflict')
    .transform((grid) => grid.join(''))

export const PlayRequest = z.object({ puzzle: Puzzle, mode: Mode, turnstile: z.string() })
export type PlayRequest = z.input<typeof PlayRequest>

export const PlayResponse = z.discriminatedUnion('type', [
    z.object({ type: z.literal('game'), url: z.url(), token: z.string() }),
    z.object({ type: z.literal('queued') }),
])

export type PlayResponse = z.infer<typeof PlayResponse>

export const LiveGame = GameSummary.extend({ url: z.url() })
export type LiveGame = z.infer<typeof LiveGame>

export const RecentGame = GameSummary.extend({ endedAt: z.number() })
export type RecentGame = z.infer<typeof RecentGame>

export const LiveResponse = z.object({ games: z.array(LiveGame), recent: z.array(RecentGame) })

export type LiveResponse = z.infer<typeof LiveResponse>
