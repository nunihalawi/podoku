import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// in production podoku.dev/api/* is routed to the lobby worker; locally that's `wrangler dev` in lobby/
export default defineConfig({
    plugins: [react()],
    server: { port: 5173, proxy: { '/api': 'http://localhost:8787' } },
})
