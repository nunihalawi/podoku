import { useCallback, useEffect, useRef, useState } from 'react'

export const SPEEDS = [0.25, 1, 4, 16, 64]
// steps per second at 1×: slow enough to read the board, quick enough that a solve doesn't take all day
const BASE = 6

export type Playhead = ReturnType<typeof usePlayhead>

// where in the game's history we're looking. by default it follows the live edge; scrubbing or stepping detaches it,
// and playing past the end while the game is still going reattaches it
export function usePlayhead({ total, live }: { total: number; live: boolean }) {
    const [follow, setFollow] = useState(true)
    const [held, setHeld] = useState(0)
    const [playing, setPlaying] = useState(false)
    const [speed, setSpeed] = useState(1)
    const last = Math.max(0, total - 1)
    const index = follow ? last : Math.min(held, last)

    const seek = useCallback(
        (i: number) => {
            setFollow(false)
            setHeld(Math.max(0, Math.min(i, last)))
        },
        [last],
    )
    const step = useCallback(
        (by: number) => {
            setPlaying(false)
            seek(index + by)
        },
        [index, seek],
    )
    const goLive = useCallback(() => {
        setPlaying(false)
        setFollow(true)
    }, [])
    const toggle = useCallback(() => {
        if (playing) return setPlaying(false)
        if (follow || index >= last) seek(0)
        setPlaying(true)
    }, [playing, follow, index, last, seek])

    // advance on animation frames, carrying fractional steps over so slow speeds still move
    // (the live edge moves every frame during a solve, so it's read through a ref rather than restarting the loop)
    const now = useRef({ index, last, live })
    now.current = { index, last, live }
    useEffect(() => {
        if (!playing) return
        let frame = 0
        let then = performance.now()
        let carry = now.current.index
        const tick = (time: number) => {
            carry += ((time - then) / 1000) * BASE * speed
            then = time
            const { last, live } = now.current
            if (carry >= last) {
                setPlaying(false)
                if (live) setFollow(true)
                else setHeld(last)
                return
            }
            setHeld(Math.floor(carry))
            frame = requestAnimationFrame(tick)
        }
        frame = requestAnimationFrame(tick)
        return () => cancelAnimationFrame(frame)
    }, [playing, speed])

    return { index, follow, playing, speed, setSpeed, seek, step, goLive, toggle, interval: 1000 / (BASE * speed) }
}
