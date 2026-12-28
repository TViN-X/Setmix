import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { QuickConvertApp } from './components/QuickConvertApp.tsx'
import { I18nProvider } from './lib/i18n.tsx'
import { AppearanceProvider } from './lib/appearance.tsx'

const isQuickConvert =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('mode') === 'quick-convert'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <AppearanceProvider>
        {isQuickConvert ? <QuickConvertApp /> : <App />}
      </AppearanceProvider>
    </I18nProvider>
  </StrictMode>,
)
