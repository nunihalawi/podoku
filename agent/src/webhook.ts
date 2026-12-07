// the referee for player moves. every pod binding in a game cluster is sent here before the API server stores it.
// a player's bind skips the scheduler, so nothing else checks row, column and box in play mode.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { aDigit, canPlace, type Grid, cellOf as position } from '@podoku/protocol/sudoku'
import { parse } from './operator.ts'
import type { Game } from './pool.ts'

type AdmissionReview = {
    request: { uid: string; name: string; object?: { target?: { name?: string } } }
}

export function review({ body, game }: { body: AdmissionReview; game: Game | undefined }) {
    const { uid, name: pod, object } = body.request
    const verdict = (message?: string) => ({
        apiVersion: 'admission.k8s.io/v1',
        kind: 'AdmissionReview',
        response: message ? { uid, allowed: false, status: { code: 403, message } } : { uid, allowed: true },
    })
    if (!game) return verdict('this cluster has no game')
    // watch mode: only the scheduler binds, and it already applied the rules as anti-affinity
    if (game.mode === 'watch') return verdict()

    const node = object?.target?.name ?? ''
    const match = node.match(/^cell-(\d)(\d)$/)
    if (!match) return verdict(`${node} is not a cell`)
    const cell = Number(match[1]) * 9 + Number(match[2])
    const { digit, row } = parse(pod)
    if (Math.floor(cell / 9) !== row) return verdict(`${pod} belongs in row ${row + 1}`)
    const grid = game.board.grid()
    if (grid[cell] !== 0) return verdict(`${node} already holds ${aDigit(grid[cell] ?? 0)}`)
    return verdict(conflict({ grid, cell, digit }))
}

function conflict({ grid, cell, digit }: { grid: Grid; cell: number; digit: number }): string | undefined {
    if (canPlace({ grid, cell, digit })) return undefined
    const here = position(cell)
    for (const unit of ['column', 'box', 'row'] as const) {
        const key = unit === 'column' ? 'col' : unit
        const clash = grid.some((d, i) => d === digit && i !== cell && position(i)[key] === here[key])
        if (clash) return `there's already ${aDigit(digit)} in this ${unit}`
    }
    return undefined
}

// the API server only calls webhooks over https; it trusts this cert through the webhook config's caBundle
export async function webhookTls() {
    const dir = await mkdtemp(`${tmpdir()}/podoku-tls-`)
    await promisify(execFile)('openssl', [
        'req',
        '-x509',
        // rsa: macOS's LibreSSL writes EC keys with explicit curve parameters, which Go (the API server) rejects
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '3650',
        '-subj',
        '/CN=podoku-agent',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        `${dir}/key.pem`,
        '-out',
        `${dir}/cert.pem`,
    ])
    return { key: await readFile(`${dir}/key.pem`, 'utf8'), cert: await readFile(`${dir}/cert.pem`, 'utf8') }
}
