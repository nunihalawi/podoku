import type { LiveResponse, PlayRequest, PlayResponse } from '@podoku/protocol/api'
import type { GameSummary, Mode } from '@podoku/protocol/host'
import { type ReactNode, useEffect, useState } from 'react'
import { DIFFICULTIES } from '../puzzles.ts'
import { Turnstile } from '../turnstile.tsx'

export const tokenKey = (url: string) => `podoku:token:${url}`
export const gameHref = (url: string) => `?game=${encodeURIComponent(url)}`

// locally the lobby skips the check (DEV_SKIP_TURNSTILE in lobby/.dev.vars), so there's no widget to solve
const DEV_TOKEN = import.meta.env.DEV ? 'dev' : undefined

const MODES: Record<Mode, string> = {
    watch: 'the scheduler places every pod. when it gets stuck, an operator evicts one and tries again.',
    play: 'you bind the pods yourself. an admission webhook turns down the illegal moves.',
}

type Tab = 'live' | 'recent'

export function Home() {
    // undefined until someone picks: then it follows whether anything is live
    const [tab, setTab] = useState<Tab>()

    return (
        <main className="page home">
            <header className="top">
                <h1>podoku</h1>
                <nav className="faint">
                    made by <a href="https://nuni.lol">nuni</a> ·{' '}
                    <a className="writeup" href="https://nuni.lol/blog/podoku">
                        writeup
                    </a>
                </nav>
            </header>
            <p>
                kubernetes solves a sudoku. every game gets its own cluster: the 81 cells are nodes, each digit is a
                pod, and the stock scheduler fills the board.
            </p>
            <Start onWatch={() => setTab('live')} />
            <Games tab={tab} onTab={setTab} />
        </main>
    )
}

function Start(props: { onWatch: () => void }) {
    const { onWatch } = props
    const [choice, setChoice] = useState<string>(DIFFICULTIES[0].id)
    const [drawn, setDrawn] = useState(() => Object.fromEntries(DIFFICULTIES.map((d) => [d.id, d.next()])))
    const [custom, setCustom] = useState('')
    const [mode, setMode] = useState<Mode>('watch')
    const [turnstile, setTurnstile] = useState(DEV_TOKEN)
    const [generation, setGeneration] = useState(0)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState<ReactNode>()

    const puzzle = choice === 'custom' ? custom.replace(/\s/g, '') : drawn[choice]

    async function start() {
        if (!puzzle || !turnstile) return
        setBusy(true)
        setNotice(undefined)
        try {
            const res = await fetch('/api/play', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ puzzle, mode, turnstile } satisfies PlayRequest),
            })
            if (!res.ok) return setNotice(await res.text())
            const reply = (await res.json()) as PlayResponse
            if (reply.type === 'queued') {
                const { games } = (await (await fetch('/api/live')).json()) as LiveResponse
                return setNotice(
                    games.length > 0 ? (
                        <>
                            every cluster is taken right now.{' '}
                            <button
                                type="button"
                                className="inline-link"
                                onClick={() => {
                                    onWatch()
                                    glideToGames()
                                }}
                            >
                                watch a running game
                            </button>{' '}
                            instead.
                        </>
                    ) : (
                        'every cluster is getting ready. try again in a few seconds.'
                    ),
                )
            }
            sessionStorage.setItem(tokenKey(reply.url), reply.token)
            location.assign(gameHref(reply.url))
        } catch (err) {
            setNotice(String(err))
        } finally {
            setBusy(false)
            setGeneration((g) => g + 1)
        }
    }

    // picking the selected difficulty again draws another puzzle
    function pick(d: (typeof DIFFICULTIES)[number]) {
        if (choice === d.id) setDrawn((all) => ({ ...all, [d.id]: d.next() }))
        setChoice(d.id)
    }

    return (
        <section>
            <h2>pick a puzzle:</h2>
            <div className="puzzles">
                {DIFFICULTIES.map((d) => (
                    <button
                        key={d.id}
                        type="button"
                        aria-pressed={choice === d.id}
                        className="puzzle"
                        onClick={() => pick(d)}
                    >
                        <MiniGrid puzzle={drawn[d.id] ?? ''} />
                        <span className="name">
                            {d.name}
                            {choice === d.id && d.id !== 'inkala' && <span className="reroll"> ↻ another</span>}
                        </span>
                        <span className="faint">{d.note}</span>
                    </button>
                ))}
                <button
                    type="button"
                    aria-pressed={choice === 'custom'}
                    className="puzzle"
                    onClick={() => setChoice('custom')}
                >
                    <MiniGrid puzzle={'0'.repeat(81)} />
                    <span className="name">your own</span>
                    <span className="faint">81 digits, 0 or . for empty</span>
                </button>
            </div>
            {choice === 'custom' && (
                <textarea
                    className="custom"
                    // biome-ignore lint/a11y/noAutofocus: the user just asked for this field
                    autoFocus
                    value={custom}
                    spellCheck={false}
                    placeholder="530070000600195000098000060…"
                    onChange={(e) => setCustom(e.target.value)}
                />
            )}

            <h2>who solves it:</h2>
            <div className="segmented">
                {(['watch', 'play'] as const).map((m) => (
                    <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
                        {m === 'watch' ? 'kubernetes' : 'you'}
                    </button>
                ))}
            </div>
            <p className="faint mode-note">{MODES[mode]}</p>

            <div className="go">
                <button type="button" className="primary" disabled={!puzzle || !turnstile || busy} onClick={start}>
                    {busy ? 'leasing a cluster…' : 'start'}
                </button>
                {!DEV_TOKEN && <Turnstile onToken={setTurnstile} generation={generation} />}
            </div>
            {notice && <p className="notice">{notice}</p>}
        </section>
    )
}

function Games(props: { tab: Tab | undefined; onTab: (tab: Tab) => void }) {
    const { tab, onTab } = props
    const [live, setLive] = useState<LiveResponse>()

    useEffect(() => {
        const load = () =>
            fetch('/api/live')
                .then((res) => res.json() as Promise<LiveResponse>)
                .then(setLive)
                .catch(() => setLive({ games: [], recent: [] }))
        void load()
        const timer = setInterval(load, 3_000)
        return () => clearInterval(timer)
    }, [])

    if (!live) return null
    const shown = tab ?? (live.games.length > 0 ? 'live' : 'recent')

    return (
        <section id="games">
            <div className="segmented games-tabs">
                {(['live', 'recent'] as const).map((t) => (
                    <button key={t} type="button" aria-pressed={shown === t} onClick={() => onTab(t)}>
                        {t}
                    </button>
                ))}
            </div>
            {shown === 'live' ? (
                <ul className="leaders scroll">
                    {live.games.length === 0 && <li className="faint">nobody right now. start one above.</li>}
                    {live.games.map((g) => (
                        <li key={g.gameId}>
                            <span>{g.gameId}</span>
                            <i />
                            <a href={gameHref(g.url)}>
                                {progress(g)}, started {ago(g.startedAt)}
                            </a>
                        </li>
                    ))}
                </ul>
            ) : (
                <ul className="leaders scroll">
                    {live.recent.length === 0 && <li className="faint">no games yet.</li>}
                    {live.recent.map((g) => (
                        <li key={g.gameId}>
                            <span>{g.gameId}</span>
                            <i />
                            <span className="faint">
                                {progress(g)}, ended {ago(g.endedAt)}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    )
}

function glideToGames() {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
    document.getElementById('games')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' })
}

function progress(game: GameSummary) {
    return `${game.solved ? 'solved' : `${game.filled}/81`}, ${game.evictions} evictions`
}

function MiniGrid(props: { puzzle: string }) {
    return (
        <span className="mini" aria-hidden>
            {[...props.puzzle].map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed 81 cells
                <i key={i} className={c === '0' || c === '.' ? '' : 'given'} />
            ))}
        </span>
    )
}

function ago(at: number) {
    const s = Math.round((Date.now() - at) / 1000)
    if (s < 60) return `${s}s ago`
    if (s < 3600) return `${Math.floor(s / 60)}m ago`
    return s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`
}
