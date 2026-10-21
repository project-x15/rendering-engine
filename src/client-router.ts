import { h, hydrate, render } from 'preact'
import { matchRoute } from './router.js'
import type { PageData, Route } from './types.js'

/**
 * Client-side router. The server owns the first load (SSR HTML for web, CSR
 * shell for TV); after that this module takes over: link clicks and the back
 * button fetch `/api/data/*` instead of doing a full page reload.
 */

/**
 * True when the click is a plain left-click without browser shortcuts.
 * Modified clicks must keep their default behavior (new tab, OS integration).
 */
export function isPlainClick(
  event: Pick<MouseEvent, 'defaultPrevented' | 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  )
}

/**
 * Returns the pathname to navigate to, or null when the link must keep its
 * default browser behavior: other origin, new tab/window, download, query
 * string (no client route semantics yet), or a same-page hash jump.
 */
export function linkTarget(
  anchor: HTMLAnchorElement,
  current: { origin: string; pathname: string },
): string | null {
  if (anchor.target && anchor.target !== '_self') return null
  if (anchor.hasAttribute('download')) return null
  const url = new URL(anchor.href)
  if (url.origin !== current.origin) return null
  if (url.search) return null
  if (url.pathname === current.pathname && url.hash) return null
  return url.pathname
}

/**
 * Manual anchor walk instead of Element.closest: 2015-era TV browsers
 * (the CSR shell target) do not reliably implement closest().
 */
function closestAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  // SAFETY: click targets are DOM nodes; text nodes are skipped below.
  let node: Node | null = target as Node | null
  while (node && node.nodeType === 1) {
    if (node.nodeName === 'A') {
      // SAFETY: nodeName 'A' at nodeType 1 is an HTMLAnchorElement.
      return node as HTMLAnchorElement
    }
    node = node.parentNode
  }
  return null
}

let navSeq = 0

/**
 * Fetches page data and renders the matched route.
 * Unknown paths and failed fetches fall back to a full load, so the server
 * answers with its own 404 instead of the client guessing.
 */
async function show(root: HTMLElement, routes: Route[], pathname: string, push: boolean): Promise<void> {
  const seq = ++navSeq
  const match = matchRoute(routes, pathname)
  if (!match) {
    location.href = pathname
    return
  }
  if (push) history.pushState({}, '', pathname)
  let data: Partial<PageData>
  try {
    const response = await fetch('/api/data' + pathname)
    if (!response.ok) {
      location.href = pathname
      return
    }
    // SAFETY: /api/data/<path> returns the route's getData() JSON.
    data = (await response.json()) as Partial<PageData>
  } catch {
    location.href = pathname // network or parse failure — the server answers
    return
  }
  if (seq !== navSeq) return // a newer navigation superseded this one
  render(h(match.route.component, { data }), root)
}

/**
 * Boots the initial view from `/api/data/*` and installs the client router.
 * Used by the TV entry, whose shell starts with an empty #app.
 */
export function bootClientRouter(root: HTMLElement, routes: Route[]): void {
  void show(root, routes, location.pathname, false)
  installClientRouter(root, routes)
}

/**
 * Boots the engine client on the standard `#app` mount, so an entry file is
 * just `attach(routes)`.
 *
 * SSR pages carry `#app[data-ssr]` and `__DATA__`, so they hydrate the server
 * HTML. The CSR shell carries neither, so it fetches the initial view from
 * `/api/data/*` like any later navigation.
 */
export function attach(routes: Route[]): void {
  const root = document.getElementById('app')
  if (!root) return

  if (!root.hasAttribute('data-ssr')) {
    bootClientRouter(root, routes)
    return
  }

  const match = matchRoute(routes, location.pathname)
  if (!match) return
  // SAFETY: __DATA__ is the JSON object getData() returned for this route.
  const data = JSON.parse(
    document.getElementById('__DATA__')?.textContent ?? '{}',
  ) as Partial<PageData>
  hydrate(h(match.route.component, { data }), root)
  installClientRouter(root, routes)
}

/**
 * Installs click interception and back/forward handling on an already
 * rendered view (the web entry hydrates first, then calls this).
 */
export function installClientRouter(root: HTMLElement, routes: Route[]): void {
  document.addEventListener('click', (event) => {
    if (!isPlainClick(event)) return
    const anchor = closestAnchor(event.target)
    if (!anchor) return
    const target = linkTarget(anchor, location)
    if (!target) return
    event.preventDefault()
    void show(root, routes, target, true)
  })
  window.addEventListener('popstate', () => {
    void show(root, routes, location.pathname, false)
  })
}