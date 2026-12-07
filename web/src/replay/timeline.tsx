import { useEffect, useRef } from 'react'
import { type Step, toneOf } from './steps.ts'
import { type Playhead, SPEEDS } from './use-playhead.ts'

type Props = { steps: Step[]; total: number; playhead: Playhead; live: boolean }

export function Timeline(props: Props) {
    const { steps, total, playhead, live } = props
    const { index, follow, playing, speed } = playhead

    return (
        <div className="timeline">
            <Strip steps={steps} total={total} playhead={playhead} />
            <div className="transport">
                <Icon label="back to the start" onClick={() => playhead.seek(0)} d="M5 4v16M19 4 8 12l11 8z" />
                <Icon label="previous step" onClick={() => playhead.step(-1)} d="M17 4 7 12l10 8z" />
                <Icon
                    label={playing ? 'pause' : 'play'}
                    onClick={playhead.toggle}
                    d={playing ? 'M7 4h3v16H7zM14 4h3v16h-3z' : 'M7 4l12 8-12 8z'}
                    primary
                />
                <Icon label="next step" onClick={() => playhead.step(1)} d="M7 4l10 8-10 8z" />
                <button
                    type="button"
                    className={follow ? 'live on' : 'live'}
                    onClick={playhead.goLive}
                    title={live ? 'follow the cluster as it happens' : 'jump to the end'}
                >
                    <i />
                    {live ? 'live' : 'end'}
                </button>
                <span className="where">
                    {total ? index + 1 : 0}
                    <span className="faint"> / {total}</span>
                </span>
                <fieldset className="speeds" aria-label="playback speed">
                    {SPEEDS.map((s) => (
                        <button key={s} type="button" aria-pressed={s === speed} onClick={() => playhead.setSpeed(s)}>
                            {s === 0.25 ? '¼' : s}×
                        </button>
                    ))}
                </fieldset>
            </div>
        </div>
    )
}

function Icon(props: { label: string; d: string; onClick: () => void; primary?: boolean }) {
    return (
        <button
            type="button"
            className={props.primary ? 'icon primary-icon' : 'icon'}
            aria-label={props.label}
            title={props.label}
            onClick={props.onClick}
        >
            <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d={props.d} />
            </svg>
        </button>
    )
}

const TONE = { good: '#326ce5', bad: '#dc2626', done: '#000' }
// while a solve streams in, the strip redraws at most this often
const REDRAW_MS = 250

// the whole history at a glance: blue ticks where pods were bound, red where the search backed up. drag to scrub
function Strip(props: { steps: Step[]; total: number; playhead: Playhead }) {
    const { steps, total, playhead } = props
    const canvas = useRef<HTMLCanvasElement>(null)
    const fraction = total > 1 ? playhead.index / (total - 1) : 1
    const latest = useRef({ steps, total })
    latest.current = { steps, total }
    const drawn = useRef({ at: 0, timer: 0, draw: () => {} })

    // the canvas is only resized when its box changes; every redraw buckets the steps into pixel columns, so it's a
    // few hundred rects however long the history is
    useEffect(() => {
        const el = canvas.current
        const g = el?.getContext('2d')
        if (!el || !g) return
        let width = 0
        let height = 0
        const draw = () => {
            drawn.current.at = performance.now()
            const { steps, total } = latest.current
            const ratio = window.devicePixelRatio || 1
            g.setTransform(ratio, 0, 0, ratio, 0, 0)
            g.clearRect(0, 0, width, height)
            g.globalAlpha = 1
            g.fillStyle = '#f5f5f5'
            g.fillRect(0, height / 2 - 1, width, 2)
            const columns = Math.max(1, Math.floor(width / 2))
            const good = new Uint8Array(columns)
            const bad = new Uint8Array(columns)
            let done = -1
            for (let i = 0; i < total; i++) {
                const step = steps[i]
                if (!step) continue
                const tone = toneOf(step)
                if (tone === 'quiet') continue
                const column = total > 1 ? Math.round((i / (total - 1)) * (columns - 1)) : 0
                if (tone === 'good') good[column] = 1
                else if (tone === 'bad') bad[column] = 1
                else done = column
            }
            g.globalAlpha = 0.45
            for (let c = 0; c < columns; c++) {
                if (good[c]) {
                    g.fillStyle = TONE.good
                    g.fillRect(c * 2, height / 2 + 1, 1.5, height / 2 - 4)
                }
                if (bad[c]) {
                    g.fillStyle = TONE.bad
                    g.fillRect(c * 2, 3, 1.5, height / 2 - 4)
                }
            }
            if (done >= 0) {
                g.globalAlpha = 1
                g.fillStyle = TONE.done
                g.fillRect(done * 2, height / 2 + 1, 1.5, height / 2 - 4)
            }
        }
        drawn.current.draw = draw
        const observer = new ResizeObserver(([entry]) => {
            if (!entry) return
            const ratio = window.devicePixelRatio || 1
            width = entry.contentRect.width
            height = entry.contentRect.height
            el.width = Math.round(width * ratio)
            el.height = Math.round(height * ratio)
            draw()
        })
        observer.observe(el)
        return () => {
            observer.disconnect()
            clearTimeout(drawn.current.timer)
            drawn.current.timer = 0
        }
    }, [])

    // biome-ignore lint/correctness/useExhaustiveDependencies: redraw whenever the history grows or is replaced
    useEffect(() => {
        const d = drawn.current
        if (d.timer) return
        const wait = Math.max(0, d.at + REDRAW_MS - performance.now())
        d.timer = window.setTimeout(() => {
            d.timer = 0
            d.draw()
        }, wait)
    }, [steps, total])

    const seekTo = (e: React.PointerEvent) => {
        const { left, width } = e.currentTarget.getBoundingClientRect()
        playhead.seek(Math.round(((e.clientX - left) / width) * (total - 1)))
    }

    return (
        <div
            className="strip"
            role="slider"
            tabIndex={-1}
            aria-label="history"
            aria-valuemin={1}
            aria-valuemax={total}
            aria-valuenow={playhead.index + 1}
            onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId)
                seekTo(e)
            }}
            onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) seekTo(e)
            }}
        >
            <canvas ref={canvas} />
            <div className="ahead" style={{ left: `${fraction * 100}%` }} />
            <div className="head" style={{ left: `${fraction * 100}%` }} />
        </div>
    )
}
