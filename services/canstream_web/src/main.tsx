import 'leaflet/dist/leaflet.css'
import './styles.css'

import React from 'react'
import ReactDOM from 'react-dom/client'
import { RouterProvider, createBrowserRouter } from 'react-router-dom'

import App from './App'
import { loadConfig } from './config'

const root = ReactDOM.createRoot(document.getElementById('root')!)

loadConfig().then(
  () => {
    // a data router (App's own <Routes> inside it), so a page can hold back navigation while it
    // has unsaved changes (useBlocker)
    const router = createBrowserRouter([{ path: '*', element: <App /> }])
    root.render(
      <React.StrictMode>
        <RouterProvider router={router} />
      </React.StrictMode>,
    )
  },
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
