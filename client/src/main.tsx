import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import { bootstrapAuth, whenTokenReady } from './api/auth'
import AuthGate from './components/AuthGate'
import VersionBanner from './components/VersionBanner'

/**
 * 旧 chunk 404 的自动恢复。
 *
 * 场景：发版后浏览器回到旧页面（BFCache 恢复、或 index.html 从 HTTP 缓存拿到），
 * 页面里的动态 import 指向 `InfraPanel-<oldhash>.js` —— 文件已被新版本替换，
 * 请求 404，整个路由白屏，用户只能手动硬刷新。
 *
 * Vite 在动态 import 失败时会派发 `vite:preloadError`；在这里 reload 一次，
 * 浏览器就会重新取 index.html（服务端对它设了 no-cache），拿到新的 hash 名单。
 *
 * 用 sessionStorage 做闸门：**一次会话只自动 reload 一次**。否则如果新 chunk
 * 本身就 404（部署不完整），reload 会变成无限循环，比白屏更糟。
 */
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', () => {
    const KEY = 'openlog.reloadedForStaleChunk'
    try {
      if (!sessionStorage.getItem(KEY)) {
        sessionStorage.setItem(KEY, '1')
        window.location.reload()
      }
    } catch {
      // 隐私模式下 sessionStorage 可能抛错；此时不自动刷新，交给用户手动处理
    }
  })
}

const root = ReactDOM.createRoot(document.getElementById('root')!)

// Install the fetch interceptor synchronously, then wait for the token before the
// first render. Without this, components mount and call withWsToken() while
// `GET /api/auth/token` is still in flight, so the very first WebSocket is sent
// without `?token=` and the server answers 401 — on every cold load.
//
// `whenTokenReady()` is internally bounded (TOKEN_FETCH_TIMEOUT_MS in api/auth.ts),
// so awaiting the REAL resolution cannot hang the app. Do not reintroduce a
// Promise.race with a short budget: that renders before the token arrives and
// leaves sockets opened in that window unauthenticated.
async function start() {
  bootstrapAuth()
  try {
    await whenTokenReady()
  } catch {
    // Token resolution failed (offline / not on localhost). Render anyway; the
    // app falls back to the dev loopback bypass or surfaces a 401 once.
  }
  root.render(
    <React.StrictMode>
      {/* 生产模式下远端浏览器拿不到自动令牌，AuthGate 负责要求用户输入一次 */}
      <AuthGate>
        <App />
        {/* 版本变更提示：发版后页面不刷新时由它提醒，避免「改了却看不到」 */}
        <VersionBanner />
      </AuthGate>
    </React.StrictMode>,
  )
}

void start()
