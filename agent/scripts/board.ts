// prints the board as the cluster sees it. givens plain, scheduled digits in cyan.
// usage: kubectl get pods -o json | node agent/scripts/board.ts
import { readFileSync } from 'node:fs'

type Pod = { metadata: { labels?: Record<string, string> }; spec: { nodeName?: string } }

const pods: Pod[] = JSON.parse(readFileSync(0, 'utf8')).items
const board: string[] = Array(81).fill('.')
let pending = 0

for (const pod of pods) {
    const digit = pod.metadata.labels?.digit
    const cell = pod.spec.nodeName?.match(/^cell-(\d)(\d)$/)
    if (!digit) continue
    if (!cell) {
        pending++
        continue
    }
    const i = Number(cell[1]) * 9 + Number(cell[2])
    board[i] = pod.metadata.labels?.given === '1' ? digit : `\x1b[36m${digit}\x1b[0m`
}

for (let row = 0; row < 9; row++) {
    if (row % 3 === 0) console.log('+-------+-------+-------+')
    const cells = board.slice(row * 9, row * 9 + 9)
    console.log(`| ${cells.slice(0, 3).join(' ')} | ${cells.slice(3, 6).join(' ')} | ${cells.slice(6).join(' ')} |`)
}
console.log('+-------+-------+-------+')
console.log(`filled ${board.filter((c) => c !== '.').length}/81, pending ${pending}`)
