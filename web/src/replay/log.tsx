import type { Mode } from '@podoku/protocol/host'
import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { line, type Step, toneOf } from './steps.ts'

type Props = { steps: Step[]; total: number; index: number; startedAt: number; mode: Mode; onSeek: (i: number) => void }

// matches .log li in styles.css; every row is this tall, so a row's position is just its index
const ROW = 24
// room above the first row and below the last, so either can be centered instead of sitting in the fade
const PAD = 96
// rows rendered past each edge of the view, so a fast scroll doesn't show blank space for a frame
const OVERSCAN = 12

// the event stream around the playhead: what's done is dark, what's coming is faint. the whole history scrolls, but a
// long solve has tens of thousands of steps, so only the rows in view are rendered
export function Log(props: Props) {
    const { steps, total, index, startedAt, mode, onSeek } = props
    const list = useRef<HTMLDivElement>(null)
    const [view, setView] = useState({ top: 0, height: 0 })
    const seekRef = useRef(onSeek)
    seekRef.current = onSeek
    const seek = useCallback((i: number) => seekRef.current(i), [])

    const measure = useCallback(() => {
        const el = list.current
        if (el) setView({ top: el.scrollTop, height: el.clientHeight })
    }, [])

    useLayoutEffect(() => {
        const el = list.current
        if (!el) return
        const observer = new ResizeObserver(measure)
        observer.observe(el)
        return () => observer.disconnect()
    }, [measure])

    // keep the current step in the middle whenever the playhead moves (scrolling the list, never the page). between
    // moves, e.g. while paused, the list scrolls freely
    // biome-ignore lint/correctness/useExhaustiveDependencies: recenter only when the playhead moves
    useLayoutEffect(() => {
        const el = list.current
        if (!el) return
        el.scrollTop = PAD + index * ROW + ROW / 2 - el.clientHeight / 2
        measure()
    }, [index])

    const first = Math.max(0, Math.floor((view.top - PAD) / ROW) - OVERSCAN)
    const last = Math.min(total, Math.ceil((view.top - PAD + view.height) / ROW) + OVERSCAN)
    const rows = []
    for (let i = first; i < last; i++) {
        const step = steps[i]
        if (!step) continue
        const where = i === index ? 'current' : i > index ? 'ahead' : ''
        rows.push(<Row key={i} i={i} step={step} where={where} startedAt={startedAt} mode={mode} onSeek={seek} />)
    }
    return (
        <div className="log" ref={list} onScroll={measure}>
            <ol style={{ height: PAD * 2 + total * ROW }}>{rows}</ol>
        </div>
    )
}

type RowProps = { i: number; step: Step; where: string; startedAt: number; mode: Mode; onSeek: (i: number) => void }

const Row = memo(function Row(props: RowProps) {
    const { i, step, where, startedAt, mode, onSeek } = props
    return (
        <li style={{ top: PAD + i * ROW }}>
            <button type="button" className={`${toneOf(step)} ${where}`} onClick={() => onSeek(i)}>
                <span className="time">{((step.at - startedAt) / 1000).toFixed(2)}</span>
                <span className="who">{step.actor}</span>
                <span>{line({ step, mode })}</span>
            </button>
        </li>
    )
})
