import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Game } from './pages/game.tsx'
import { Home } from './pages/home.tsx'
import 'allo-font/allo-friendly.css'
import './styles.css'

// one page, two views: ?game=<agent url> watches (or plays) that game, anything else is the lobby
const game = new URLSearchParams(location.search).get('game')

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')
createRoot(root).render(<StrictMode>{game ? <Game url={game} /> : <Home />}</StrictMode>)
