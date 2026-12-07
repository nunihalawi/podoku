// solves a puzzle on the current kubeconfig context: wipes any previous board, then runs the operator.
// usage: node agent/scripts/operate.ts <81 chars>
import { CoreV1Api, KubeConfig } from '@kubernetes/client-node'
import { parseGrid } from '@podoku/protocol/sudoku'
import { solve } from '../src/operator.ts'

const puzzle = parseGrid(process.argv[2] ?? '')
const kc = new KubeConfig()
kc.loadFromDefault()
const core = kc.makeApiClient(CoreV1Api)

await core.deleteCollectionNamespacedPod({ namespace: 'default', labelSelector: 'digit', gracePeriodSeconds: 0 })
while ((await core.listNamespacedPod({ namespace: 'default', labelSelector: 'digit' })).items.length > 0) {
    await new Promise((r) => setTimeout(r, 200))
}

const abort = new AbortController()
process.once('SIGINT', () => abort.abort())
const started = Date.now()
const { placements, backtracks } = await solve({ kc, puzzle, signal: abort.signal })
console.log(`solved: ${placements} placements, ${backtracks} backtracks, ${(Date.now() - started) / 1000}s`)
