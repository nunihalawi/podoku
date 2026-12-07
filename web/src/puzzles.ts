import { generate } from '@podoku/protocol/sudoku'

// a fresh random puzzle per pick, always with exactly one solution. fewer clues usually means more evictions
// in watch mode, but not always: the hard ones range from no backtracking to a few hundred evictions.
export const DIFFICULTIES = [
    { id: 'easy', name: 'easy', note: '40 clues', next: () => generate({ clues: 40 }) },
    { id: 'medium', name: 'medium', note: '32 clues', next: () => generate({ clues: 32 }) },
    { id: 'hard', name: 'hard', note: 'as few clues as it gets, ~24', next: () => generate({ clues: 0 }) },
    {
        id: 'inkala',
        name: "world's hardest",
        note: "inkala's, ~3,000 evictions",
        next: () => '800000000003600000070090200050007000000045700000100030001000068008500010090000400',
    },
] as const
