import type { HistoryEvent, PodView } from '@podoku/protocol/events'
import type { Mode } from '@podoku/protocol/host'
import { aDigit, cellName, peersOf } from '@podoku/protocol/sudoku'

// who did it. the api server and etcd are on every step's path; the webhook only reviews bindings
export type Actor = 'operator' | 'scheduler' | 'kwok' | 'you'

export type Kind =
    | 'pin'
    | 'create'
    | 'ungate'
    | 'unschedulable'
    | 'bind'
    | 'run'
    | 'evict'
    | 'delete'
    | 'label'
    | 'solved'

// one meaningful change in the cluster. the watch stream also carries no-op updates (conditions, resourceVersions),
// which are dropped
export type Step = {
    at: number
    kind: Kind
    actor: Actor
    pod?: string
    digit?: number
    row?: number
    cell?: number
    again?: boolean
    on?: boolean
    message?: string
}

export function classify({
    event,
    before,
    mode,
    deleted,
}: {
    event: HistoryEvent
    before: PodView | undefined
    mode: Mode
    deleted: Set<string>
}): Step | undefined {
    const { at } = event
    if (event.type === 'solved') return { at, kind: 'solved', actor: 'operator' }
    if (event.type === 'label') {
        const { cell, digit, on } = event
        return { at, kind: 'label', actor: 'operator', cell, digit, on }
    }
    const { verb, pod } = event
    const base = { at, pod: pod.name, digit: pod.digit, row: Number(pod.name.split('-r')[1]) }
    if (verb === 'ADDED') {
        if (pod.cell !== undefined) return { ...base, kind: 'pin', actor: 'operator', cell: pod.cell }
        return { ...base, kind: 'create', actor: 'operator', again: deleted.has(pod.name) }
    }
    if (verb === 'DELETED') return { ...base, kind: 'delete', actor: 'kwok', cell: before?.cell ?? pod.cell }
    if (!before) return undefined
    const mover: Actor = mode === 'play' ? 'you' : 'operator'
    if (pod.phase === 'leaving' && before.phase !== 'leaving')
        return { ...base, kind: 'evict', actor: mover, cell: pod.cell }
    if (pod.cell !== undefined && before.cell === undefined) {
        return { ...base, kind: 'bind', actor: mode === 'play' ? 'you' : 'scheduler', cell: pod.cell }
    }
    if (pod.running && !before.running) return { ...base, kind: 'run', actor: 'kwok', cell: pod.cell }
    if (before.phase === 'gated' && pod.phase === 'pending') return { ...base, kind: 'ungate', actor: 'operator' }
    // a freshly ungated pod still carries the gate's message; the scheduler's own verdict replaces it
    const verdict = pod.phase === 'pending' && pod.message && !pod.message.includes('scheduling gates')
    if (verdict && pod.message !== before.message) {
        return { ...base, kind: 'unschedulable', actor: 'scheduler', message: pod.message }
    }
    return undefined
}

export type Placed = { digit: number; pod: string; given: boolean; leaving: boolean }

export type ClusterState = {
    cells: (Placed | undefined)[]
    // podoku.dev/no-<digit> labels per node
    nos: number[][]
    pods: Map<string, { cell: number | undefined; running: boolean }>
    evictions: number
    binds: number
    writes: number
    solved: boolean
}

export function empty(): ClusterState {
    return {
        cells: Array.from({ length: 81 }, () => undefined),
        nos: Array.from({ length: 81 }, () => []),
        pods: new Map(),
        evictions: 0,
        binds: 0,
        writes: 0,
        solved: false,
    }
}

export function apply({ state, step }: { state: ClusterState; step: Step }) {
    const { cell, pod, digit } = step
    state.writes++
    switch (step.kind) {
        case 'create':
            if (pod) state.pods.set(pod, { cell: undefined, running: false })
            break
        case 'pin':
        case 'bind':
            if (cell === undefined || !pod || !digit) break
            state.cells[cell] = { digit, pod, given: step.kind === 'pin', leaving: false }
            state.pods.set(pod, { cell, running: false })
            if (step.kind === 'bind') state.binds++
            break
        case 'run': {
            const p = pod && state.pods.get(pod)
            if (p) p.running = true
            break
        }
        case 'evict': {
            const placed = cell === undefined ? undefined : state.cells[cell]
            if (placed) placed.leaving = true
            state.evictions++
            break
        }
        case 'delete':
            if (cell !== undefined && state.cells[cell]?.pod === pod) state.cells[cell] = undefined
            if (pod) state.pods.delete(pod)
            break
        case 'solved':
            state.solved = true
            break
        case 'label':
            if (cell === undefined || !digit) break
            {
                const nos = state.nos[cell] ?? []
                state.nos[cell] = step.on ? [...new Set([...nos, digit])].sort() : nos.filter((d) => d !== digit)
            }
            break
    }
}

function clone(state: ClusterState): ClusterState {
    return {
        ...state,
        cells: state.cells.map((c) => c && { ...c }),
        nos: [...state.nos],
        pods: new Map([...state.pods].map(([name, pod]) => [name, { ...pod }])),
    }
}

const CHECKPOINT = 1024

// the cluster as of the playhead (steps 0..index), plus what the narration reads from just before it. replaying
// from zero every frame is too slow once a search runs to tens of thousands of steps, so the replayer keeps a cursor
// that only moves forward, and checkpoints to jump back to
export class Replayer {
    private steps: Step[] = []
    private state = empty()
    private position = 0
    private checkpoints = new Map<number, ClusterState>()

    view({ steps, index }: { steps: Step[]; index: number }) {
        if (steps !== this.steps) {
            this.steps = steps
            this.state = empty()
            this.position = 0
            this.checkpoints = new Map([[0, empty()]])
        }
        const target = Math.max(0, index)
        if (target < this.position) {
            let at = Math.floor(target / CHECKPOINT) * CHECKPOINT
            while (!this.checkpoints.has(at)) at -= CHECKPOINT
            this.state = clone(this.checkpoints.get(at) ?? empty())
            this.position = at
        }
        while (this.position < target) {
            const step = steps[this.position]
            if (!step) break
            apply({ state: this.state, step })
            this.position++
            if (this.position % CHECKPOINT === 0) this.checkpoints.set(this.position, clone(this.state))
        }
        const step = steps[index]
        const before = step ? candidates({ state: this.state, step }) : []
        const state = clone(this.state)
        if (step) apply({ state, step })
        return { state, step, candidates: before, solvedBefore: this.state.solved }
    }
}

// the nodes the scheduler's filters would leave for a pod: its row, empty, no digit twin in column or box, no
// no-<digit> label
export function candidates({ state, step }: { state: ClusterState; step: Step }): number[] {
    const { row, digit } = step
    if (row === undefined || !digit || !['ungate', 'bind', 'unschedulable'].includes(step.kind)) return []
    const out: number[] = []
    for (let cell = row * 9; cell < row * 9 + 9; cell++) {
        if (state.cells[cell] || state.nos[cell]?.includes(digit)) continue
        if (peersOf(cell).some((peer) => state.cells[peer]?.digit === digit)) continue
        out.push(cell)
    }
    return out
}

export type Tone = 'quiet' | 'good' | 'bad' | 'done'

export function toneOf(step: Step): Tone {
    if (step.kind === 'bind') return 'good'
    if (step.kind === 'evict' || step.kind === 'unschedulable' || (step.kind === 'label' && step.on)) return 'bad'
    if (step.kind === 'solved') return 'done'
    return 'quiet'
}

// kubectl-ish one-liner for the event log
export function line({ step, mode }: { step: Step; mode: Mode }): string {
    const pod = `pod/${step.pod}`
    const node = step.cell === undefined ? '' : cellName(step.cell)
    switch (step.kind) {
        case 'pin':
            return `${pod} created on ${node} (clue)`
        case 'create':
            return `${pod} ${step.again ? 'recreated' : 'created'}${mode === 'play' ? '' : ', gated'}`
        case 'ungate':
            return `${pod} ungated`
        case 'unschedulable':
            return `${pod} unschedulable`
        case 'bind':
            return `${pod} bound to ${node}`
        case 'run':
            return `${pod} running`
        case 'evict':
            return `${pod} evicted from ${node}`
        case 'delete':
            return `${pod} deleted`
        case 'label':
            return `node/${node} ${step.on ? 'labeled' : 'unlabeled'} no-${step.digit}`
        case 'solved':
            return 'sudoku/game Solved=True'
    }
}

// what happened, in plain words. `options` are the pod's legal cells before the step
export function explain({
    step,
    options,
    mode,
    solved,
}: {
    step: Step
    options: number[]
    mode: Mode
    solved: boolean
}): string {
    const pod = step.pod ?? ''
    const node = step.cell === undefined ? '' : cellName(step.cell)
    const digit = step.digit ?? 0
    const n = options.length
    switch (step.kind) {
        case 'pin':
            return `${pod} is a clue, so the operator creates it with nodeName: ${node} already set. it never meets the scheduler.`
        case 'create':
            if (mode === 'play') {
                return step.again
                    ? `the operator recreates ${pod} so you can place it again.`
                    : `the operator creates ${pod}, ${aDigit(digit)} for row ${(step.row ?? 0) + 1}, for a scheduler named "player". there isn't one, so it waits for you.`
            }
            return step.again
                ? `the operator recreates ${pod} with its gate back on, so it waits its turn again.`
                : `the operator creates ${pod}, ${aDigit(digit)} for row ${(step.row ?? 0) + 1}. a scheduling gate keeps the scheduler away until it's its turn.`
        case 'ungate':
            return `the operator lifts ${pod}'s gate. it's the pod with the fewest cells left (${n === 0 ? 'none' : n}), so it goes next. the scheduler picks it up.`
        case 'unschedulable':
            return `${verdict({ message: step.message ?? '', digit })} ${pod} stays pending, so the operator backs up.`
        case 'bind':
            if (mode === 'play') {
                return `you bind ${pod} to ${node}. the admission webhook checks the row, column and box, and lets it through.`
            }
            return `the scheduler filters the nodes down to ${n === 1 ? 'one' : n}${n > 1 ? ', scores them' : ''} and binds ${pod} to ${node}. the admission webhook lets it through.`
        case 'run':
            return `kwok, standing in for the kubelet on ${node}, reports ${pod} running.`
        case 'evict':
            return mode === 'play'
                ? `you evict ${pod} from ${node}.`
                : `the operator evicts ${pod} from ${node} to back up.`
        case 'delete':
            return `kwok finishes ${pod} off and the api server deletes it. ${node} is free.`
        case 'label':
            return step.on
                ? `${aDigit(digit)} on ${node} led to a dead end. the operator labels the node podoku.dev/no-${digit}, so the scheduler won't try it there again on this branch.`
                : solved
                  ? `the puzzle is solved, so the operator tidies up: the no-${digit} label comes off ${node}.`
                  : `the operator backs up past ${node}, so its no-${digit} label no longer applies and comes off.`
        case 'solved':
            return 'every pod is bound. the operator sets Solved=True on the sudoku resource.'
    }
}

// "0/82 nodes are available: 72 Too many pods, 1 node(s) had untolerated taint(s), ..." in plain words
function verdict({ message, digit }: { message: string; digit: number }): string {
    const [, total, list] = /^\d+\/(\d+) nodes are available: (.*?)\. /.exec(message) ?? []
    if (!total || !list) return message
    const reasons: Record<string, (count: number) => string> = {
        'Too many pods': (c) => `${c} already hold a pod`,
        "node(s) didn't match pod anti-affinity rules": (c) =>
            `${c} ${c === 1 ? 'has' : 'have'} ${aDigit(digit)} in ${c === 1 ? 'its' : 'their'} column or box`,
        "node(s) didn't match Pod's node affinity/selector": (c) =>
            `${c} ${c === 1 ? 'is' : 'are'} in another row or labeled no-${digit}`,
        'node(s) had untolerated taint(s)': (c) => `${c} ${c === 1 ? 'is' : 'are'} the control plane`,
    }
    const parts = list.split(', ').map((part) => {
        const [, count, reason] = /^(\d+) (.*)$/.exec(part) ?? []
        const say = reason ? reasons[reason] : undefined
        return say ? say(Number(count)) : part
    })
    return `none of the ${total} nodes fit: ${parts.join(', ')}.`
}
