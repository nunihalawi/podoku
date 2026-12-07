// regenerates manifests/nodes.yaml: the 81 cell nodes every game cluster gets at boot, each holding exactly one pod.
// the digit pods depend on the puzzle, so the operator creates them (src/operator.ts).
// usage: node agent/scripts/manifests.ts
import { writeFileSync } from 'node:fs'
import { cellName, cellOf } from '@podoku/protocol/sudoku'

const out = (file: string) => new URL(`../manifests/${file}`, import.meta.url)

const node = (i: number) => {
    const { row, col, box } = cellOf(i)
    return `apiVersion: v1
kind: Node
metadata:
  name: ${cellName(i)}
  labels:
    type: sudoku
    row: "${row}"
    col: "${col}"
    box: "${box}"
status:
  # pods: 1 is what keeps two digits out of the same cell
  allocatable: { cpu: "1", memory: 1Gi, pods: "1" }
  capacity: { cpu: "1", memory: 1Gi, pods: "1" }
`
}

writeFileSync(out('nodes.yaml'), Array.from({ length: 81 }, (_, i) => node(i)).join('---\n'))
