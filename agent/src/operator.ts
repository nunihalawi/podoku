// the reconcile loop for one cluster: a Sudoku named "game" appears → seed the board → solve it (watch) or keep it
// playable (play) → mark the Sudoku Solved.
//
// solving is a depth-first search where kubernetes makes every move. every (digit, row) is one pod: "7 in row 3" can
// only go in row 3, it just has to pick a column. every pod starts behind a scheduling gate. the operator releases one
// at a time (the one with the fewest legal cells) and the stock scheduler picks its cell under the anti-affinity
// rules. on a dead end the operator evicts the latest placement and labels that cell `podoku.dev/no-<digit>`, so the
// scheduler can't pick it again on this branch. when a pod runs out of cells, its labels are cleared and the search
// backs up one more step. finite options, each tried once per branch: it always finishes, either solved or proven
// unsolvable.
import { setTimeout as sleep } from 'node:timers/promises'
import {
    CoreV1Api,
    CustomObjectsApi,
    type KubeConfig,
    makeInformer,
    PatchStrategy,
    setHeaderOptions,
    type V1Pod,
} from '@kubernetes/client-node'
import type { Mode } from '@podoku/protocol/host'
import { canPlace, cellName, type Grid, isSolved, parseGrid } from '@podoku/protocol/sudoku'

export const NAMESPACE = 'default'
export const SUDOKU = { group: 'podoku.dev', version: 'v1', namespace: NAMESPACE, plural: 'sudokus', name: 'game' }
const GATE = 'podoku.dev/turn'
const merge = setHeaderOptions('Content-Type', PatchStrategy.MergePatch)

type Step = { pod: string; cell: number }
type Board = Awaited<ReturnType<typeof watchBoard>>

export async function operate({ kc, signal }: { kc: KubeConfig; signal: AbortSignal }) {
    const custom = kc.makeApiClient(CustomObjectsApi)
    let sudoku: { spec: { puzzle: string; mode: Mode } } | undefined
    while (!sudoku) {
        signal.throwIfAborted()
        sudoku = await custom.getNamespacedCustomObject(SUDOKU).catch(() => undefined)
        if (!sudoku) await sleep(100)
    }

    const puzzle = parseGrid(sudoku.spec.puzzle)
    const board = await watchBoard({ kc, signal })
    try {
        if (sudoku.spec.mode === 'watch') {
            await solveOn({ board, puzzle })
        } else {
            await keepPlayable({ board, puzzle })
        }
    } finally {
        await board.stop()
    }

    await custom.patchNamespacedCustomObjectStatus(
        {
            ...SUDOKU,
            body: {
                status: {
                    conditions: [
                        {
                            type: 'Solved',
                            status: 'True',
                            reason: 'Solved',
                            lastTransitionTime: new Date().toISOString(),
                        },
                    ],
                },
            },
        },
        merge,
    )
}

// solves a puzzle on whatever cluster kc points at, without a Sudoku (agent/scripts/operate.ts)
export async function solve({ kc, puzzle, signal }: { kc: KubeConfig; puzzle: Grid; signal: AbortSignal }) {
    const board = await watchBoard({ kc, signal })
    try {
        return await solveOn({ board, puzzle })
    } finally {
        await board.stop()
    }
}

async function watchBoard({ kc, signal }: { kc: KubeConfig; signal: AbortSignal }) {
    const core = kc.makeApiClient(CoreV1Api)
    const informer = makeInformer(
        kc,
        `/api/v1/namespaces/${NAMESPACE}/pods`,
        () => core.listNamespacedPod({ namespace: NAMESPACE, labelSelector: 'digit' }),
        'digit',
    )
    await informer.start()

    const pods = () => new Map(informer.list(NAMESPACE).map((p) => [p.metadata?.name ?? '', p]))
    const until = async ({ done, what }: { done: () => boolean; what: string }) => {
        const deadline = Date.now() + 30_000
        while (!done()) {
            signal.throwIfAborted()
            if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
            await sleep(10)
        }
    }
    const grid = (): Grid => {
        const g: number[] = Array(81).fill(0)
        for (const pod of pods().values()) {
            const cell = cellOf(pod)
            if (cell !== undefined && !pod.metadata?.deletionTimestamp) g[cell] = digitOf(pod)
        }
        return g
    }
    const create = async (body: V1Pod) => {
        const name = body.metadata?.name ?? ''
        await core.createNamespacedPod({ namespace: NAMESPACE, body })
        await until({ done: () => pods().has(name), what: `${name} to exist` })
    }
    return { core, signal, pods, until, grid, create, stop: async () => informer.stop() }
}

// clues are pinned with nodeName, so they skip the scheduler. returns the (digit, row) pods the puzzle leaves open.
async function seed({ board, puzzle, freePod }: { board: Board; puzzle: Grid; freePod: (name: string) => V1Pod }) {
    for (let i = 0; i < 81; i++) {
        const digit = puzzle[i] as number
        if (digit !== 0) await board.create(givenPod({ cell: i, digit }))
    }
    const free = []
    for (let row = 0; row < 9; row++) {
        for (let digit = 1; digit <= 9; digit++) {
            const placedInRow = puzzle.slice(row * 9, row * 9 + 9).includes(digit)
            if (!placedInRow) free.push(`d${digit}-r${row}`)
        }
    }
    await Promise.all(free.map((name) => board.create(freePod(name))))
    return free
}

// play mode: the player binds pods and evicts them to undo. an evicted pod is recreated so it can be placed again.
async function keepPlayable({ board, puzzle }: { board: Board; puzzle: Grid }) {
    const free = await seed({ board, puzzle, freePod: playerPod })
    while (!isSolved(board.grid())) {
        board.signal.throwIfAborted()
        const pods = board.pods()
        for (const name of free) {
            if (pods.has(name)) continue
            // the cache can lag a create we just made; that one already exists, which is the goal
            await board.core
                .createNamespacedPod({ namespace: NAMESPACE, body: playerPod(name) })
                .catch((err: { code?: number }) => {
                    if (err.code !== 409) throw err
                })
        }
        await sleep(100)
    }
}

async function solveOn({ board, puzzle }: { board: Board; puzzle: Grid }) {
    const { core, pods, until, grid, create } = board

    // cells tried and failed by each pod on the current branch, mirrored as node labels the pod's affinity avoids
    const tried = new Map<string, Set<number>>()
    const label = ({ cell, digit, on }: { cell: number; digit: number; on: boolean }) =>
        core.patchNode(
            { name: cellName(cell), body: { metadata: { labels: { [`podoku.dev/no-${digit}`]: on ? '' : null } } } },
            merge,
        )
    const options = ({ pod, grid }: { pod: string; grid: Grid }) => {
        const { digit, row } = parse(pod)
        const cells = Array.from({ length: 9 }, (_, col) => row * 9 + col)
        return cells.filter((c) => grid[c] === 0 && canPlace({ grid, cell: c, digit }) && !tried.get(pod)?.has(c))
    }

    // ungate and wait for the scheduler's choice
    const release = async (pod: string): Promise<number> => {
        await core.patchNamespacedPod(
            { name: pod, namespace: NAMESPACE, body: { spec: { schedulingGates: null } } },
            merge,
        )
        await until({ done: () => cellOf(pods().get(pod)) !== undefined, what: `${pod} to be scheduled` })
        return cellOf(pods().get(pod)) as number
    }
    // gates can only be removed, so putting a pod back means evicting it and creating it again
    const takeBack = async (pod: string) => {
        await core.createNamespacedPodEviction({
            name: pod,
            namespace: NAMESPACE,
            body: { metadata: { name: pod, namespace: NAMESPACE } },
        })
        await until({ done: () => !pods().has(pod), what: `${pod} to be gone` })
        await create(digitPod(pod))
    }

    const stack: Step[] = []
    let placements = 0
    let backtracks = 0

    try {
        const free = await seed({ board, puzzle, freePod: digitPod })

        while (!isSolved(grid())) {
            const g = grid()
            const waiting = free.filter((p) => !stack.some((s) => s.pod === p))
            const ranked = waiting
                .map((pod) => ({ pod, n: options({ pod, grid: g }).length }))
                .sort((a, b) => a.n - b.n)
            let next = ranked[0]?.n && !unitStuck(g) ? ranked[0].pod : undefined

            // dead end: undo the latest placement, mark it tried, and retry that pod or keep backing up
            while (!next) {
                const last = stack.pop()
                if (!last) throw new Error('no solution')
                backtracks++
                const { digit } = parse(last.pod)
                const pod = last.pod
                tried.set(pod, (tried.get(pod) ?? new Set()).add(last.cell))
                await label({ cell: last.cell, digit, on: true })
                await takeBack(pod)
                if (options({ pod, grid: grid() }).length > 0) {
                    next = pod
                } else {
                    for (const cell of tried.get(pod) ?? []) await label({ cell, digit, on: false })
                    tried.delete(pod)
                }
            }

            let cell = await release(next)
            // the scheduler can bind before its cache has seen a fresh no-<digit> label; just try again
            while (tried.get(next)?.has(cell)) {
                await takeBack(next)
                cell = await release(next)
            }
            stack.push({ pod: next, cell })
            placements++
        }
    } finally {
        for (const [pod, cells] of tried) {
            for (const cell of cells) await label({ cell, digit: parse(pod).digit, on: false })
        }
    }
    return { placements, backtracks }
}

// forward check: a column or box missing a digit with no legal cell left for it means this branch is already dead,
// even if every row still has options
function unitStuck(g: Grid): boolean {
    const columns = Array.from({ length: 9 }, (_, c) => Array.from({ length: 9 }, (_, k) => k * 9 + c))
    const boxes = Array.from({ length: 9 }, (_, b) =>
        Array.from({ length: 9 }, (_, k) => (Math.floor(b / 3) * 3 + Math.floor(k / 3)) * 9 + (b % 3) * 3 + (k % 3)),
    )
    return [...columns, ...boxes].some((unit) =>
        [1, 2, 3, 4, 5, 6, 7, 8, 9].some(
            (d) =>
                !unit.some((i) => g[i] === d) &&
                !unit.some((i) => g[i] === 0 && canPlace({ grid: g, cell: i, digit: d })),
        ),
    )
}

export function parse(pod: string) {
    const [, digit, row] = pod.match(/^d(\d)-r(\d)$/) ?? []
    return { digit: Number(digit), row: Number(row) }
}

export function digitOf(pod: V1Pod) {
    return Number(pod.metadata?.labels?.digit)
}

export function cellOf(pod: V1Pod | undefined) {
    const match = pod?.spec?.nodeName?.match(/^cell-(\d)(\d)$/)
    return match ? Number(match[1]) * 9 + Number(match[2]) : undefined
}

const container = [{ name: 'digit', image: 'podoku/digit' }]

function givenPod({ cell, digit }: { cell: number; digit: number }): V1Pod {
    return {
        metadata: { name: `d${digit}-r${Math.floor(cell / 9)}`, labels: { digit: String(digit), given: '1' } },
        spec: { nodeName: cellName(cell), containers: container },
    }
}

// the sudoku rules, as the scheduler sees them: stay in your row, no same digit in your column or box,
// and avoid cells this digit already tried on the current branch
function digitPod(name: string): V1Pod {
    const { digit, row } = parse(name)
    const sameDigit = { labelSelector: { matchLabels: { digit: String(digit) } } }
    return {
        metadata: { name, labels: { digit: String(digit), given: '0' } },
        spec: {
            schedulingGates: [{ name: GATE }],
            nodeSelector: { type: 'sudoku', row: String(row) },
            affinity: {
                nodeAffinity: {
                    requiredDuringSchedulingIgnoredDuringExecution: {
                        nodeSelectorTerms: [
                            { matchExpressions: [{ key: `podoku.dev/no-${digit}`, operator: 'DoesNotExist' }] },
                        ],
                    },
                },
                podAntiAffinity: {
                    requiredDuringSchedulingIgnoredDuringExecution: [
                        { ...sameDigit, topologyKey: 'col' },
                        { ...sameDigit, topologyKey: 'box' },
                    ],
                },
            },
            terminationGracePeriodSeconds: 0,
            containers: container,
        },
    }
}

// play mode: no scheduler is called "player", so the pod waits until the player binds it (the webhook referees)
function playerPod(name: string): V1Pod {
    const { digit } = parse(name)
    return {
        metadata: { name, labels: { digit: String(digit), given: '0' } },
        spec: { schedulerName: 'player', terminationGracePeriodSeconds: 0, containers: container },
    }
}
