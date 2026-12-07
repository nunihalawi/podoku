import type { BindRequest, ClearRequest, GameEnd } from '@podoku/protocol/events'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Board } from '../board/board.tsx'
import { Log } from '../replay/log.tsx'
import { Stage } from '../replay/stage.tsx'
import { type ClusterState, explain, Replayer, toneOf } from '../replay/steps.ts'
import { Timeline } from '../replay/timeline.tsx'
import { usePlayhead } from '../replay/use-playhead.ts'
import { useGame } from '../use-game.ts'
import { tokenKey } from './home.tsx'

const ENDED: Record<GameEnd | 'gone', string> = {
    solved: 'solved. the cluster has been deleted.',
    expired: 'time ran out, so the cluster was deleted.',
    abandoned: 'everyone left, so the cluster was deleted.',
    error: 'something broke in the cluster, so it was deleted.',
    gone: "this game isn't running anymore.",
}

export function Game(props: { url: string }) {
    const { url } = props
    const state = useGame(url)
    const token = sessionStorage.getItem(tokenKey(url)) ?? undefined
    const { meta, steps, count, solvedIndex } = state
    const live = !state.ended && solvedIndex < 0
    const playhead = usePlayhead({ total: count, live })
    const { index, follow } = playhead
    const [replayer] = useState(() => new Replayer())
    const now = useMemo(() => replayer.view({ steps, index }), [replayer, steps, index])
    const mode = meta?.mode ?? 'watch'
    // in play mode the board takes moves only at the live edge; scrubbed back, it's a replay like any other
    const playing = mode === 'play' && token !== undefined && live && follow

    // the playhead changes every frame while playing; the listener reads it through a ref instead of rebinding
    const keys = useRef({ playhead, playing })
    keys.current = { playhead, playing }
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const { playhead, playing } = keys.current
            if (e.target instanceof HTMLElement && e.target.closest('button, input, textarea')) return
            const by = e.shiftKey ? 10 : 1
            if (e.key === ' ') {
                e.preventDefault()
                playhead.toggle()
            } else if (e.key === '[' || (e.key === 'ArrowLeft' && !playing)) {
                e.preventDefault()
                playhead.step(-by)
            } else if (e.key === ']' || (e.key === 'ArrowRight' && !playing)) {
                e.preventDefault()
                playhead.step(by)
            }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [])

    const focus = now.step && { cell: now.step.cell, options: now.candidates, tone: toneOf(now.step) }
    const duration = follow ? 0 : playhead.playing ? playhead.interval * 0.9 : 600

    return (
        <main className="page game">
            <header className="top">
                <a href="/">
                    <h1>podoku</h1>
                </a>
                <span className="faint">
                    {meta?.gameId ?? '…'}
                    {meta && ` · ${meta.mode === 'watch' ? 'kubernetes is solving' : 'you are solving'}`}
                </span>
            </header>
            {!meta && !state.ended && <p className="faint">connecting to the cluster…</p>}
            {state.ended && <p className={`banner ${state.ended}`}>{ENDED[state.ended]}</p>}
            {meta && (
                <div className="layout">
                    <div className="left">
                        <Stats
                            state={now.state}
                            seconds={
                                follow && live
                                    ? undefined
                                    : ((steps[index]?.at ?? meta.startedAt) - meta.startedAt) / 1000
                            }
                            startedAt={meta.startedAt}
                            solved={solvedIndex >= 0 && index >= solvedIndex}
                        />
                        <Stage
                            index={index}
                            step={now.step}
                            state={now.state}
                            options={now.candidates}
                            mode={mode}
                            duration={duration}
                        >
                            {playing ? (
                                <Play url={url} token={token} puzzle={meta.puzzle} state={now.state} />
                            ) : (
                                <Board
                                    puzzle={meta.puzzle}
                                    state={now.state}
                                    focus={follow && live ? undefined : focus}
                                />
                            )}
                        </Stage>
                        <Timeline steps={steps} total={count} playhead={playhead} live={live} />
                        {mode === 'play' && !token && live && (
                            <p className="faint">you're watching someone else's game.</p>
                        )}
                        {mode === 'play' && token && live && !follow && (
                            <p className="faint">you're looking back. go live to keep playing.</p>
                        )}
                    </div>
                    <aside className="replay">
                        <p className="story">
                            {now.step
                                ? explain({ step: now.step, options: now.candidates, mode, solved: now.solvedBefore })
                                : 'waiting for the cluster…'}
                        </p>
                        <h2>events</h2>
                        <Log
                            steps={steps}
                            total={count}
                            index={index}
                            startedAt={meta.startedAt}
                            mode={mode}
                            onSeek={playhead.seek}
                        />
                    </aside>
                </div>
            )}
        </main>
    )
}

// as of the playhead. `seconds` is unset at the live edge, where the clock keeps running
function Stats(props: { state: ClusterState; seconds: number | undefined; startedAt: number; solved: boolean }) {
    const { state, startedAt, solved } = props
    const now = useNow(props.seconds === undefined)
    const bound = state.cells.filter((c) => c && !c.leaving).length
    const seconds = Math.max(0, Math.round(props.seconds ?? (now - startedAt) / 1000))
    return (
        <p className="stats">
            <Stat label="pods bound" value={`${bound}/81`} />
            <Stat label="evictions" value={state.evictions} />
            <Stat
                label={solved ? 'solved in' : 'elapsed'}
                value={`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
            />
        </p>
    )
}

function Stat(props: { label: string; value: string | number }) {
    return (
        <span className="stat">
            <b>{props.value}</b> <span className="faint">{props.label}</span>
        </span>
    )
}

// play mode: pick a cell, then a digit binds pod d<digit>-r<row> to it. backspace evicts whatever is there.
function Play(props: { url: string; token: string; puzzle: string; state: ClusterState }) {
    const { url, token, puzzle, state } = props
    const [selected, setSelected] = useState<number>(() => puzzle.indexOf('0'))
    // stays up until the next move lands or the selection moves, so retrying doesn't flash the hint in between
    const [error, setError] = useState<{ cell: number; message: string; attempt: number }>()
    const row = Math.floor(selected / 9)
    const select = useCallback((cell: number) => {
        setSelected(cell)
        setError(undefined)
    }, [])

    const send = useCallback(
        async ({ path, body }: { path: 'bind' | 'clear'; body: BindRequest | ClearRequest }) => {
            const res = await fetch(`${url}/${path}`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
            if (res.ok) return setError(undefined)
            const message = (await res.text()).replace(/^admission webhook "[^"]+" denied the request: /, '')
            setError((e) => ({ cell: body.cell, message, attempt: (e?.attempt ?? 0) + 1 }))
        },
        [url, token],
    )

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const moves: Record<string, number> = { ArrowUp: -9, ArrowDown: 9, ArrowLeft: -1, ArrowRight: 1 }
            const move = moves[e.key]
            if (move !== undefined) {
                e.preventDefault()
                select((selected + move + 81) % 81)
            } else if (/^[1-9]$/.test(e.key)) {
                void send({ path: 'bind', body: { cell: selected, digit: Number(e.key) } })
            } else if (['Backspace', 'Delete', '0'].includes(e.key)) {
                void send({ path: 'clear', body: { cell: selected } })
            }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [selected, send, select])

    return (
        <div className="play">
            <Board
                puzzle={puzzle}
                state={state}
                selected={selected}
                onSelect={select}
                denied={error && { cell: error.cell, attempt: error.attempt }}
            />
            <div className="pad">
                {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => (
                    <button
                        key={d}
                        type="button"
                        onClick={() => void send({ path: 'bind', body: { cell: selected, digit: d } })}
                        title={`bind pod/d${d}-r${row} to cell-${row}${selected % 9}`}
                    >
                        {d}
                    </button>
                ))}
                <button
                    type="button"
                    className="clear"
                    onClick={() => void send({ path: 'clear', body: { cell: selected } })}
                >
                    evict
                </button>
            </div>
            <p className={error ? 'denial' : 'hint faint'}>
                {error
                    ? error.message
                    : `cell-${row}${selected % 9} · type 1–9 to bind, backspace to evict, arrows to move`}
            </p>
        </div>
    )
}

function useNow(ticking: boolean) {
    const [now, setNow] = useState(Date.now())
    useEffect(() => {
        if (!ticking) return
        const timer = setInterval(() => setNow(Date.now()), 1_000)
        return () => clearInterval(timer)
    }, [ticking])
    return now
}
