// 81 cells, row-major (left to right, top to bottom), 0 = empty
export type Grid = readonly number[]

export type Cell = { row: number; col: number; box: number }

export function parseGrid(input: string): Grid {
    const chars = [...input.trim()]
    if (chars.length !== 81) throw new Error(`expected 81 characters, got ${chars.length}`)
    return chars.map((char, i) => {
        if (char === '0' || char === '.') return 0
        if (char >= '1' && char <= '9') return Number(char)
        throw new Error(`invalid character "${char}" at index ${i}`)
    })
}

export function cellOf(i: number): Cell {
    const row = Math.floor(i / 9)
    const col = i % 9
    return { row, col, box: Math.floor(row / 3) * 3 + Math.floor(col / 3) }
}

export function cellName(i: number): string {
    const { row, col } = cellOf(i)
    return `cell-${row}${col}`
}

// the 20 other cells sharing a row, column or box with cell i
export function peersOf(i: number): readonly number[] {
    return PEERS[i] ?? []
}

const PEERS = Array.from({ length: 81 }, (_, i) => {
    const { row, col, box } = cellOf(i)
    const boxStart = Math.floor(box / 3) * 27 + (box % 3) * 3
    const peers = new Set<number>()
    for (let k = 0; k < 9; k++) {
        peers
            .add(row * 9 + k)
            .add(k * 9 + col)
            .add(boxStart + Math.floor(k / 3) * 9 + (k % 3))
    }
    peers.delete(i)
    return [...peers]
})

// ignores whatever currently sits in the cell, so the operator can ask "would this digit be legal here?"
export function canPlace({ grid, cell, digit }: { grid: Grid; cell: number; digit: number }): boolean {
    return peersOf(cell).every((p) => grid[p] !== digit)
}

export function isConsistent(grid: Grid): boolean {
    return grid.every((digit, i) => digit === 0 || canPlace({ grid, cell: i, digit }))
}

export function isSolved(grid: Grid): boolean {
    return grid.length === 81 && grid.every((digit) => digit >= 1 && digit <= 9) && isConsistent(grid)
}

// "a 3", "an 8"
export function aDigit(digit: number): string {
    return digit === 8 ? 'an 8' : `a ${digit}`
}

// a random puzzle with exactly one solution: fill a random grid, then empty cells in random order as long as the
// solution stays unique, stopping at `clues` givens (or wherever no further cell can go)
export function generate({ clues, random = Math.random }: { clues: number; random?: () => number }): string {
    const grid: number[] = Array(81).fill(0)
    solve({ grid, random })
    let left = 81
    for (const i of shuffle({ items: [...grid.keys()], random })) {
        if (left <= clues) break
        const digit = grid[i] ?? 0
        grid[i] = 0
        if (countSolutions({ grid, limit: 2 }) === 1) left--
        else grid[i] = digit
    }
    return grid.join('')
}

// stops counting at `limit`
export function countSolutions({ grid, limit }: { grid: number[]; limit: number }): number {
    const next = mostConstrained(grid)
    if (!next) return 1
    let count = 0
    for (const digit of next.digits) {
        grid[next.cell] = digit
        count += countSolutions({ grid, limit: limit - count })
        if (count >= limit) break
    }
    grid[next.cell] = 0
    return count
}

// fills the grid in place; with `random`, picks among the legal digits at random
function solve({ grid, random }: { grid: number[]; random: () => number }): boolean {
    const next = mostConstrained(grid)
    if (!next) return true
    for (const digit of shuffle({ items: next.digits, random })) {
        grid[next.cell] = digit
        if (solve({ grid, random })) return true
    }
    grid[next.cell] = 0
    return false
}

// the empty cell with the fewest legal digits; undefined when the grid is full
function mostConstrained(grid: Grid): { cell: number; digits: number[] } | undefined {
    let best: { cell: number; digits: number[] } | undefined
    for (let cell = 0; cell < 81; cell++) {
        if (grid[cell] !== 0) continue
        const digits = DIGITS.filter((d) => canPlace({ grid, cell, digit: d }))
        if (!best || digits.length < best.digits.length) best = { cell, digits }
        if (digits.length <= 1) break
    }
    return best
}

const DIGITS = [1, 2, 3, 4, 5, 6, 7, 8, 9]

function shuffle<T>({ items, random }: { items: T[]; random: () => number }): T[] {
    for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[items[i], items[j]] = [items[j] as T, items[i] as T]
    }
    return items
}
