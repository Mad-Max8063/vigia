import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './carta.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      // Service worker opcional: si falla, la app sigue operando en vivo.
    })
  })
}
