import type { Mode } from '@podoku/protocol/host'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { type Actor, type ClusterState, type Step, toneOf } from './steps.ts'

type Part = Actor | 'api' | 'etcd' | 'webhook'

const NAME: Record<Part, string> = {
    operator: 'operator',
    scheduler: 'scheduler',
    api: 'api server',
    etcd: 'etcd',
    webhook: 'webhook',
    kwok: 'kwok',
    you: 'you',
}

type Props = {
    index: number
    step: Step | undefined
    state: ClusterState
    options: number[]
    mode: Mode
    duration: number
    children: ReactNode
}

type Geometry = {
    width: number
    height: number
    parts: Partial<Record<Part, { x: number; y: number }>>
    board: DOMRect
}

// the control plane sits over the worker nodes (the board). each step draws a line from whoever acted to the node
// it touched; a binding also shows, faintly, every node that passed the scheduler's filters
export function Stage(props: Props) {
    const { index, step, state, options, mode, duration, children } = props
    const stage = useRef<HTMLDivElement>(null)
    const geometry = useGeometry(stage)
    const parts: Part[] =
        mode === 'play'
            ? ['you', 'operator', 'api', 'etcd', 'webhook', 'kwok']
            : ['operator', 'scheduler', 'api', 'etcd', 'webhook', 'kwok']
    const tone = step ? toneOf(step) : 'quiet'
    // every write goes through the api server into etcd; bindings get reviewed by the webhook on the way
    const through: Part[] = step ? ['api', 'etcd', ...(step.kind === 'bind' ? (['webhook'] as const) : [])] : []
    const pods = [...state.pods.values()]
    const caption: Record<Part, string> = {
        operator: mode === 'play' ? 'recreates pods' : count({ n: state.evictions, word: 'eviction' }),
        scheduler: `${pods.filter((p) => p.cell === undefined).length} waiting`,
        api: 'all writes',
        etcd: count({ n: state.writes, word: 'write' }),
        webhook: `${state.binds} allowed`,
        kwok: `${pods.filter((p) => p.running).length} running`,
        you: count({ n: state.binds, word: 'move' }),
    }

    const from = step && geometry?.parts[step.actor]
    // a cell as its column on the board's top edge (where lines land) and its top (where the beam stops)
    const column = (cell: number): Column => {
        const board = geometry?.board ?? new DOMRect()
        const size = board.width / 9
        return {
            x: board.x + (cell % 9) * size + size / 2,
            top: board.y,
            cell: board.y + Math.floor(cell / 9) * size,
            size,
        }
    }
    const target = step?.cell
    const fan = step?.kind === 'bind' && step.actor === 'scheduler' ? options.filter((c) => c !== target) : []

    return (
        <div className={`stage ${tone}`} ref={stage}>
            <div className="parts">
                {parts.map((p) => {
                    const className = `part${p === step?.actor ? ' actor' : through.includes(p) ? ' through' : ''}`
                    const body = (
                        <>
                            <span className="name">{NAME[p]}</span>
                            <span className="caption">{caption[p]}</span>
                        </>
                    )
                    if (p !== 'kwok') {
                        return (
                            <div key={p} data-part={p} className={className}>
                                {body}
                            </div>
                        )
                    }
                    // a button so the explanation is reachable by keyboard as well as hover
                    return (
                        <button
                            key={p}
                            type="button"
                            data-part={p}
                            className={className}
                            aria-describedby="kwok-callout"
                        >
                            {body}
                            <span className="callout" id="kwok-callout" role="tooltip">
                                <span className="callout-title">
                                    kwok <span className="faint">a simulated kubelet on each node</span>
                                </span>
                                <span>
                                    none of the 81 nodes are real machines. kwok is one process playing a simulated
                                    kubelet on every one of them: it renews each node&rsquo;s heartbeat lease, and when
                                    the scheduler binds a pod there, it reports the pod running. no container ever
                                    starts.
                                </span>
                                <span className="callout-foot">
                                    {pods.filter((pod) => pod.running).length} pods running · 0 containers · about half
                                    a gigabyte for the whole cluster
                                </span>
                            </span>
                        </button>
                    )
                })}
            </div>
            {children}
            {geometry && from && (
                <svg className="wires" width={geometry.width} height={geometry.height} aria-hidden="true">
                    {fan.map((cell) => (
                        <path key={cell} className="wire option" d={curve({ from, to: column(cell) })} />
                    ))}
                    {target !== undefined && (
                        <Target from={from} at={column(target)} index={index} duration={duration} />
                    )}
                </svg>
            )}
        </div>
    )
}

type Column = { x: number; top: number; cell: number; size: number }

// the line lands on the board's edge above the cell; a soft beam carries it down the column, so no digit gets
// crossed out on the way
function Target(props: { from: { x: number; y: number }; at: Column; index: number; duration: number }) {
    const { from, at, index, duration } = props
    const line = curve({ from, to: at })
    return (
        <>
            <rect className="beam" x={at.x - at.size / 2} y={at.top} width={at.size} height={at.cell - at.top} />
            <path className="wire" d={line} />
            <circle className="end" r={2.5} cx={at.x} cy={at.top} />
            {duration >= 120 && <Packet key={index} path={`${line} L${at.x} ${at.cell}`} duration={duration} />}
        </>
    )
}

function curve({ from, to }: { from: { x: number; y: number }; to: Column }) {
    const bend = (to.top - from.y) * 0.85
    return `M${from.x} ${from.y} C${from.x} ${from.y + bend} ${to.x} ${to.top - bend} ${to.x} ${to.top}`
}

// where the parts and the board are, relative to the stage; remeasured whenever the stage resizes
function useGeometry(stage: React.RefObject<HTMLDivElement | null>) {
    const [geometry, setGeometry] = useState<Geometry>()
    useLayoutEffect(() => {
        const el = stage.current
        if (!el) return
        const measure = () => {
            const box = el.getBoundingClientRect()
            const board = el.querySelector('.board')?.getBoundingClientRect()
            if (!board) return
            const parts: Geometry['parts'] = {}
            for (const part of el.querySelectorAll<HTMLElement>('[data-part]')) {
                const r = part.getBoundingClientRect()
                parts[part.dataset.part as Part] = { x: r.left - box.left + r.width / 2, y: r.bottom - box.top }
            }
            setGeometry({
                width: box.width,
                height: box.height,
                parts,
                board: new DOMRect(board.left - box.left, board.top - box.top, board.width, board.height),
            })
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(el)
        return () => observer.disconnect()
    }, [stage])
    return geometry
}

// a dot running down the line once. SMIL rather than CSS: offset-path on SVG content is still patchy
function Packet(props: { path: string; duration: number }) {
    const motion = useRef<SVGAnimateMotionElement>(null)
    const show = useRef<SVGSetElement>(null)
    useLayoutEffect(() => {
        motion.current?.beginElement()
        show.current?.beginElement()
    }, [])
    const dur = `${Math.min(props.duration, 600)}ms`
    // visible only while it runs: hidden before, or it would flash at the origin, and gone once it reaches the target
    // cell's edge, so it never sits on the digit
    return (
        <circle className="packet" r={3} visibility="hidden">
            <set ref={show} attributeName="visibility" to="visible" begin="indefinite" dur={dur} />
            <animateMotion ref={motion} path={props.path} dur={dur} begin="indefinite" />
        </circle>
    )
}

function count({ n, word }: { n: number; word: string }) {
    return `${n} ${word}${n === 1 ? '' : 's'}`
}
