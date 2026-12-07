// one watch per game, fanned out to every browser watching it (player + spectators). it's also the agent's view of
// the board: the webhook referees moves against it and the lobby's game summaries are read from it.
import { CoreV1Api, type KubeConfig, makeInformer, type V1Node, type V1Pod } from '@kubernetes/client-node'
import type { GameEnd, HistoryEvent, PodView, StreamEvent } from '@podoku/protocol/events'
import type { GameSummary, Mode } from '@podoku/protocol/host'
import { type Grid, isSolved } from '@podoku/protocol/sudoku'
import { cellOf, digitOf, NAMESPACE } from './operator.ts'

export type Board = Awaited<ReturnType<typeof watchGame>>
type Listener = (event: StreamEvent) => void

const NO = 'podoku.dev/no-'

export async function watchGame({
    kc,
    game,
}: {
    kc: KubeConfig
    game: { gameId: string; mode: Mode; puzzle: string; startedAt: number }
}) {
    const core = kc.makeApiClient(CoreV1Api)
    const pods = makeInformer(
        kc,
        `/api/v1/namespaces/${NAMESPACE}/pods`,
        () => core.listNamespacedPod({ namespace: NAMESPACE, labelSelector: 'digit' }),
        'digit',
    )
    const nodes = makeInformer(
        kc,
        '/api/v1/nodes',
        () => core.listNode({ labelSelector: 'type=sudoku' }),
        'type=sudoku',
    )
    const listeners = new Set<Listener>()
    // everything since the game started, replayed to each new viewer. ~15k events for the hardest puzzles.
    const history: HistoryEvent[] = []
    let evictions = 0
    let solved = false
    let stopped = false

    const list = () => pods.list(NAMESPACE)
    const grid = (): Grid => {
        const g: number[] = Array(81).fill(0)
        for (const pod of list()) {
            const cell = cellOf(pod)
            if (cell !== undefined && !pod.metadata?.deletionTimestamp) g[cell] = digitOf(pod)
        }
        return g
    }
    const emit = (event: HistoryEvent | Extract<StreamEvent, { type: 'ended' }>) => {
        if (event.type !== 'ended') history.push(event)
        for (const listener of listeners) listener(event)
    }
    const onPod = (verb: 'ADDED' | 'MODIFIED' | 'DELETED') => (pod: V1Pod) => {
        const view = viewOf(pod)
        if (verb === 'DELETED' && !view.given && view.cell !== undefined) evictions++
        emit({ type: 'pod', verb, pod: view, at: Date.now() })
        if (!solved && isSolved(grid())) {
            solved = true
            emit({ type: 'solved', at: Date.now() })
        }
    }
    pods.on('add', onPod('ADDED'))
    pods.on('update', onPod('MODIFIED'))
    pods.on('delete', onPod('DELETED'))

    // node labels only matter as changes: which digit the operator just ruled out of (or back into) a cell
    const labels = new Map<string, Set<number>>()
    const onNode = (node: V1Node) => {
        const name = node.metadata?.name ?? ''
        const match = name.match(/^cell-(\d)(\d)$/)
        if (!match) return
        const cell = Number(match[1]) * 9 + Number(match[2])
        const now = new Set(
            Object.keys(node.metadata?.labels ?? {})
                .filter((k) => k.startsWith(NO))
                .map((k) => Number(k.slice(NO.length))),
        )
        const before = labels.get(name) ?? new Set()
        labels.set(name, now)
        for (const digit of now) if (!before.has(digit)) emit({ type: 'label', cell, digit, on: true, at: Date.now() })
        for (const digit of before) if (!now.has(digit)) emit({ type: 'label', cell, digit, on: false, at: Date.now() })
    }
    nodes.on('add', onNode)
    nodes.on('update', onNode)

    // a dropped watch stops the informer; it relists on start, so nothing is missed
    for (const informer of [pods, nodes]) {
        informer.on('error', () => {
            if (!stopped) setTimeout(() => void informer.start(), 1_000)
        })
    }
    await Promise.all([pods.start(), nodes.start()])

    return {
        grid,
        pods: list,
        pod: (name: string) => list().find((p) => p.metadata?.name === name),
        snapshot: (): StreamEvent => ({ type: 'snapshot', ...game, history: [...history] }),
        summary: (): GameSummary => ({
            gameId: game.gameId,
            filled: grid().filter((d) => d !== 0).length,
            evictions,
            startedAt: game.startedAt,
            solved,
        }),
        subscribe(listener: Listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
        },
        viewers: () => listeners.size,
        async end(reason: GameEnd) {
            emit({ type: 'ended', reason })
            stopped = true
            await Promise.all([pods.stop(), nodes.stop()])
        },
    }
}

function viewOf(pod: V1Pod): PodView {
    const cell = cellOf(pod)
    const unscheduled = pod.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False')
    const phase = ((): PodView['phase'] => {
        if (pod.metadata?.deletionTimestamp) return 'leaving'
        if (cell !== undefined) return 'placed'
        if (pod.spec?.schedulingGates?.length) return 'gated'
        return 'pending'
    })()
    return {
        name: pod.metadata?.name ?? '',
        digit: digitOf(pod),
        given: pod.metadata?.labels?.given === '1',
        cell,
        phase,
        running: pod.status?.phase === 'Running',
        message: phase === 'pending' ? unscheduled?.message : undefined,
    }
}
