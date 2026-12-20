import 'leaflet/dist/leaflet.css'
import './styles.css'

import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'

import App from './App'
import { loadConfig } from './config'

const root = ReactDOM.createRoot(document.getElementById('root')!)

loadConfig().then(
  () =>
    root.render(
      <React.StrictMode>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </React.StrictMode>,
    ),
  (e: unknown) =>
    root.render(
      <main>
        <div className="state error" role="alert">
          <strong>CANStream couldn't start</strong>
          <div>Its settings didn't load ({String(e instanceof Error ? e.message : e)}). Reload the page to try again.</div>
        </div>
      </main>,
    ),
)
