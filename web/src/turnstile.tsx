import { useEffect, useRef } from 'react'

// cloudflare's test sitekey always passes; production builds set the real one (pulumi output turnstileSitekey)
const SITEKEY = import.meta.env.VITE_TURNSTILE_SITEKEY ?? '1x00000000000000000000AA'

type TurnstileApi = {
    render(
        el: HTMLElement,
        options: { sitekey: string; theme: 'light'; callback: (token: string) => void; 'expired-callback': () => void },
    ): string
    reset(id: string): void
    remove(id: string): void
}
declare global {
    interface Window {
        turnstile?: TurnstileApi
    }
}

// tokens are single use: bump `generation` after spending one to get a fresh challenge
export function Turnstile(props: { onToken: (token: string | undefined) => void; generation: number }) {
    const { onToken, generation } = props
    const el = useRef<HTMLDivElement>(null)
    const onTokenRef = useRef(onToken)
    onTokenRef.current = onToken

    useEffect(() => {
        void generation
        let id: string | undefined
        const mount = () => {
            if (!window.turnstile || !el.current) return false
            id = window.turnstile.render(el.current, {
                sitekey: SITEKEY,
                theme: 'light',
                callback: (token) => onTokenRef.current(token),
                'expired-callback': () => onTokenRef.current(undefined),
            })
            return true
        }
        // the script tag is async, so it may not have loaded yet
        const timer = mount() ? undefined : setInterval(() => mount() && clearInterval(timer), 100)
        return () => {
            clearInterval(timer)
            if (id) window.turnstile?.remove(id)
            onTokenRef.current(undefined)
        }
    }, [generation])

    return <div ref={el} className="turnstile" />
}
