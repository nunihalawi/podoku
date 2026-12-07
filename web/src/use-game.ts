import type { GameEnd, HistoryEvent, PodView, StreamEvent } from '@podoku/protocol/events'
import type { Mode } from '@podoku/protocol/host'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { classify, type Step } from './replay/steps.ts'

export type GameState = {
    meta: { gameId: string; mode: Mode; puzzle: string; startedAt: number } | undefined
    // append-only and shared: read it up to `count`, which is what changes when it grows. a new array means a fresh
    // history (a reconnect)
    steps: Step[]
    count: number
    solvedIndex: number
    ended: GameEnd | 'gone' | undefined
}

// the agent's SSE stream: a snapshot with the game's whole history, then every change as it happens. a busy solve
// emits hundreds of events a second, so React hears about them at most once a frame
export function useGame(url: string): GameState {
    const [store] = useState(createStore)
    useEffect(() => store.connect(url), [store, url])
    return useSyncExternalStore(store.subscribe, store.get)
}

function createStore() {
    let state: GameState = { meta: undefined, steps: [], count: 0, solvedIndex: -1, ended: undefined }
    let steps: Step[] = []
    let pods = new Map<string, PodView>()
    let deleted = new Set<string>()
    let solvedIndex = -1
    const listeners = new Set<() => void>()
    let frame = 0

    const flush = () => {
        frame = 0
        state = { ...state, steps, count: steps.length, solvedIndex }
        for (const listener of listeners) listener()
    }
    const changed = () => {
        frame ||= requestAnimationFrame(flush)
    }

    const take = (event: HistoryEvent) => {
        const mode = state.meta?.mode ?? 'watch'
        const before = event.type === 'pod' ? pods.get(event.pod.name) : undefined
        const step = classify({ event, before, mode, deleted })
        if (event.type === 'pod') {
            if (event.verb === 'DELETED') {
                pods.delete(event.pod.name)
                deleted.add(event.pod.name)
            } else pods.set(event.pod.name, event.pod)
        }
        if (!step) return
        if (step.kind === 'solved' && solvedIndex < 0) solvedIndex = steps.length
        steps.push(step)
    }

    const receive = (event: StreamEvent | { type: 'gone' }) => {
        switch (event.type) {
            case 'snapshot': {
                const { gameId, mode, puzzle, startedAt, history } = event
                state = { ...state, meta: { gameId, mode, puzzle, startedAt } }
                steps = []
                pods = new Map()
                deleted = new Set()
                solvedIndex = -1
                for (const e of history) take(e)
                break
            }
            case 'ended':
                state = { ...state, ended: event.reason }
                break
            case 'gone':
                state = { ...state, ended: state.ended ?? 'gone' }
                break
            default:
                take(event)
        }
        changed()
    }

    return {
        get: () => state,
        subscribe(listener: () => void) {
            listeners.add(listener)
            return () => listeners.delete(listener)
        },
        connect(url: string) {
            const source = new EventSource(`${url}/stream`)
            source.onmessage = (e) => {
                const event = JSON.parse(e.data) as StreamEvent
                receive(event)
                if (event.type === 'ended') source.close()
            }
            // EventSource retries dropped connections by itself; CLOSED means the agent said 404 (game over) or is gone
            source.onerror = () => {
                if (source.readyState === EventSource.CLOSED) receive({ type: 'gone' })
            }
            return () => {
                source.close()
                cancelAnimationFrame(frame)
                frame = 0
            }
        },
    }
}
