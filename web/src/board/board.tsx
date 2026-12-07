import type { ClusterState, Tone } from '../replay/steps.ts'

type Props = {
    puzzle: string
    state: ClusterState
    // what the current step touched, and the cells the scheduler could still have picked
    focus?: { cell: number | undefined; options: number[]; tone: Tone } | undefined
    selected?: number | undefined
    onSelect?: ((cell: number) => void) | undefined
    denied?: { cell: number; attempt: number } | undefined
}

// 81 nodes. a cell shows the digit pod bound to it; pods on their way out (evicted) fade. podoku.dev/no-<digit>
// labels show as small struck-out digits
export function Board(props: Props) {
    const { puzzle, state, focus, selected, onSelect, denied } = props

    return (
        <div className="board">
            {Array.from({ length: 81 }, (_, i) => {
                const placed = state.cells[i]
                const given = puzzle[i] !== '0'
                const classes = [
                    'cell',
                    given ? 'given' : placed ? 'placed' : 'empty',
                    placed?.leaving ? 'leaving' : '',
                    i === focus?.cell ? `focus ${focus.tone}` : '',
                    focus?.options.includes(i) ? 'option' : '',
                    i === selected ? 'selected' : '',
                    i === denied?.cell ? 'denied' : '',
                    i % 9 === 2 || i % 9 === 5 ? 'right' : '',
                    Math.floor(i / 9) === 2 || Math.floor(i / 9) === 5 ? 'bottom' : '',
                ]
                const nos = state.nos[i] ?? []
                return (
                    <button
                        // biome-ignore lint/suspicious/noArrayIndexKey: the 81 cells never move; a new key per denial replays the shake
                        key={`${i}-${placed?.pod ?? ''}-${i === denied?.cell ? denied.attempt : ''}`}
                        type="button"
                        className={classes.join(' ')}
                        onClick={() => onSelect?.(i)}
                        disabled={!onSelect}
                        title={`cell-${Math.floor(i / 9)}${i % 9}${placed ? ` ← pod/${placed.pod}` : ''}${nos.length ? ` · no-${nos.join(', no-')}` : ''}`}
                    >
                        <span className="digit">{placed?.digit ?? (given ? puzzle[i] : '')}</span>
                        {nos.length > 0 && <span className="nos">{nos.join('')}</span>}
                    </button>
                )
            })}
        </div>
    )
}
