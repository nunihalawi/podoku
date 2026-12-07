// agent → browser over server-sent events (GET <game url>/stream). every connect starts with a snapshot that carries
// the game's whole history, so a late viewer can still replay it from the first pod.
import type { Mode } from './host.ts'

// a digit pod, trimmed to what the board needs. names and verbs are kubernetes' own.
export type PodView = {
    name: string // d<digit>-r<row>
    digit: number
    given: boolean
    cell: number | undefined // from spec.nodeName (cell-<row><col>)
    phase: 'gated' | 'pending' | 'placed' | 'leaving'
    running: boolean // status.phase Running: kwok, standing in for the kubelet, has "started" it
    message: string | undefined // the scheduler's reason a pending pod has no node, e.g. "0/81 nodes are available: …"
}

export type GameEnd = 'solved' | 'expired' | 'abandoned' | 'error'

// what the cluster did, in order: pod watch events, the operator's podoku.dev/no-<digit> node labels (its memory of
// dead ends), and the Sudoku turning Solved
export type HistoryEvent =
    | { type: 'pod'; verb: 'ADDED' | 'MODIFIED' | 'DELETED'; pod: PodView; at: number }
    | { type: 'label'; cell: number; digit: number; on: boolean; at: number }
    | { type: 'solved'; at: number }

export type StreamEvent =
    | { type: 'snapshot'; gameId: string; mode: Mode; puzzle: string; startedAt: number; history: HistoryEvent[] }
    | HistoryEvent
    | { type: 'ended'; reason: GameEnd }

// play mode, browser → agent. the agent turns these into the same API calls the scheduler and the operator make.
export type BindRequest = { cell: number; digit: number }
export type ClearRequest = { cell: number }
