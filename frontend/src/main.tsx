import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { captureApiTokenFromUrl, listenForApiTokenLink } from './services/apiToken'

// Before anything renders or fetches.
captureApiTokenFromUrl()
listenForApiTokenLink()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
