import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ssrTemplate, csrShell } from '../src/html.js'
import { captureConsoleWarn, captureLogger } from './helpers.js'

test('ssrTemplate: wraps rendered HTML in #app', () => {
  const html = ssrTemplate({ html: '<p>hi</p>', data: {}, cssPath: '/a.css', jsPath: '/b.js' })
  assert.ok(html.includes('<div id="app" data-ssr="true"><p>hi</p></div>'))
})

test('ssrTemplate: serializes data in __DATA__', () => {
  const html = ssrTemplate({ html: '', data: { x: 1 }, cssPath: '/a.css', jsPath: '/b.js' })
  assert.ok(html.includes('__DATA__'))
  assert.ok(html.includes('{"x":1}'))
})

test('ssrTemplate: includes CSS and JS links', () => {
  const html = ssrTemplate({ html: '', data: {}, cssPath: '/style.css', jsPath: '/app.js' })
  assert.ok(html.includes('href="/style.css"'))
  assert.ok(html.includes('src="/app.js"'))
})

test('ssrTemplate: includes title when provided', () => {
  const html = ssrTemplate({ html: '', data: {}, cssPath: '/a.css', jsPath: '/b.js', title: 'My Show' })
  assert.ok(html.includes('<title>My Show</title>'))
})

test('ssrTemplate: omits title tag when not provided', () => {
  const html = ssrTemplate({ html: '', data: {}, cssPath: '/a.css', jsPath: '/b.js' })
  assert.ok(!html.includes('<title>'))
})

test('ssrTemplate: injects headContent into head', () => {
  const html = ssrTemplate({
    html: '', data: {}, cssPath: '/a.css', jsPath: '/b.js',
    headContent: '<meta name="theme-color" content="#ff0000">',
  })
  assert.ok(html.includes('<meta name="theme-color" content="#ff0000">'))
})

test('ssrTemplate: escapes </script> in data to prevent XSS', () => {
  const html = ssrTemplate({ html: '', data: { x: '</script><script>alert(1)' }, cssPath: '/a.css', jsPath: '/b.js' })
  assert.ok(!html.includes('</script><script>alert'))
  assert.ok(html.includes('<\\/script>'))
})

// HTML tag names match ASCII case-insensitively: </SCRIPT>, </ScRiPt>, and
// </script > all close a <script> element in the HTML parser. The escape must
// neutralize every case and whitespace variant, not just lowercase </script>.
// The template itself only ever emits exact lowercase `</script>` closers, so
// asserting the injected variant is absent (case-insensitive) is sound.
test('ssrTemplate: escapes uppercase </SCRIPT> in data to prevent XSS', () => {
  const html = ssrTemplate({ html: '', data: { x: '</SCRIPT><script>alert(1)' }, cssPath: '/a.css', jsPath: '/b.js' })
  assert.ok(!html.toLowerCase().includes('</script><script>alert'), 'raw uppercase close leaked')
  assert.ok(html.toLowerCase().includes('<\\/script>'), 'escaped form missing')
})

test('ssrTemplate: escapes mixed-case </ScRiPt> in data to prevent XSS', () => {
  const html = ssrTemplate({ html: '', data: { x: '</ScRiPt><script>alert(1)' }, cssPath: '/a.css', jsPath: '/b.js' })
  assert.ok(!html.toLowerCase().includes('</script><script>alert'), 'raw mixed-case close leaked')
  assert.ok(html.toLowerCase().includes('<\\/script>'), 'escaped form missing')
})

test('ssrTemplate: escapes </script end-tag variants (whitespace/slash)', () => {
  // The template never emits these variants itself, so verbatim absence is sound.
  for (const variant of ['</script	>', '</script >', '</script/>', '</SCRIPT >']) {
    const html = ssrTemplate({ html: '', data: { x: variant }, cssPath: '/a.css', jsPath: '/b.js' })
    assert.ok(
      !html.toLowerCase().includes(variant.toLowerCase()),
      `unescaped end-tag variant: ${JSON.stringify(variant)}`,
    )
  }
})

// Round-trip: extraction takes content up to the FIRST case-insensitive `</script`.
// With the fix, that is the template's own closing tag, so the JSON parses back
// exactly. Without it, an unescaped variant terminates early and parse fails.
test('ssrTemplate: escaped __DATA__ still parses back to the original value', () => {
  const payload = { x: '</ScRiPt>ok</SCRIPT></script>' }
  const html = ssrTemplate({ html: '', data: payload, cssPath: '/a.css', jsPath: '/b.js' })
  const start = html.indexOf('<script id="__DATA__"')
  const open = html.indexOf('>', start) + 1
  const end = html.toLowerCase().indexOf('</script', open)
  assert.deepEqual(JSON.parse(html.slice(open, end)), payload)
})

test('ssrTemplate: no API key in output', () => {
  const html = ssrTemplate({ html: '', data: {}, cssPath: '/a.css', jsPath: '/b.js' })
  assert.ok(!html.includes('api_key'))
})

test('csrShell: has empty #app div', () => {
  const html = csrShell({ cssPath: '/tv.css', jsPath: '/tv.js' })
  assert.ok(html.includes('<div id="app"></div>'))
})

test('csrShell: has tv-mode body class', () => {
  const html = csrShell({ cssPath: '/tv.css', jsPath: '/tv.js' })
  assert.ok(html.includes('tv-mode'))
})

test('csrShell: includes TV CSS and JS', () => {
  const html = csrShell({ cssPath: '/tv/style.css', jsPath: '/tv/app.js' })
  assert.ok(html.includes('href="/tv/style.css"'))
  assert.ok(html.includes('src="/tv/app.js"'))
})

test('csrShell: no __DATA__ script tag', () => {
  const html = csrShell({ cssPath: '/tv.css', jsPath: '/tv.js' })
  assert.ok(!html.includes('__DATA__'))
})

test('csrShell: injects headContent into head', () => {
  const html = csrShell({
    cssPath: '/tv.css', jsPath: '/tv.js',
    headContent: '<meta name="theme-color" content="#ff0000">',
  })
  assert.ok(html.includes('<meta name="theme-color" content="#ff0000">'))
})

// ── dev option (replaces process.env.NODE_ENV sniffing) ──────────────────
//
// The large-__DATA__ warning is gated on an explicit `dev` flag, not on
// process.env.NODE_ENV. This keeps html.ts environment-agnostic — the only
// runtime-environment check in the codebase is removed.

const big = { x: 'a'.repeat(150_000) } // ~150KB — over the 100KB warn threshold

test('ssrTemplate: dev:true warns through injected logger when __DATA__ exceeds threshold', () => {
  const { logger, logs } = captureLogger()
  ssrTemplate({ html: '', data: big, cssPath: '/a.css', jsPath: '/b.js', dev: true, routePath: '/big', logger })
  const warn = logs.find((l) => l.level === 'warn')
  assert.ok(warn, 'dev:true should warn on large __DATA__')
  assert.match(warn!.message, /SSR __DATA__ large/)
  assert.equal(warn!.fields!.route, '/big')
  assert.equal(typeof warn!.fields!.sizeKB, 'number', 'sizeKB must be a structured field')
})

test('ssrTemplate: dev:true with no logger falls back to console.warn', () => {
  const cap = captureConsoleWarn()
  try {
    ssrTemplate({ html: '', data: big, cssPath: '/a.css', jsPath: '/b.js', dev: true, routePath: '/big' })
    const warned = cap.messages.some((m) => /SSR __DATA__ large/.test(m))
    assert.ok(warned, 'default logger is console — warning must still fire')
  } finally {
    cap.restore()
  }
})

test('ssrTemplate: dev:false does not warn (no env sniffing)', () => {
  const { logger, logs } = captureLogger()
  ssrTemplate({ html: '', data: big, cssPath: '/a.css', jsPath: '/b.js', dev: false, routePath: '/big', logger })
  assert.equal(logs.filter((l) => l.level === 'warn').length, 0, 'dev:false must not warn regardless of NODE_ENV')
})

test('ssrTemplate: dev unset does not warn (default off, env-agnostic)', () => {
  const { logger, logs } = captureLogger()
  ssrTemplate({ html: '', data: big, cssPath: '/a.css', jsPath: '/b.js', routePath: '/big', logger })
  assert.equal(logs.filter((l) => l.level === 'warn').length, 0, 'no dev option → no warning (env-agnostic)')
})

test('ssrTemplate: maxDataSize hard cap throws regardless of dev', () => {
  // The hard cap is independent of dev — it protects production responses.
  const { logger, logs } = captureLogger()
  assert.throws(
    () => ssrTemplate({ html: '', data: big, cssPath: '/a.css', jsPath: '/b.js', dev: false, maxDataSize: 1024, routePath: '/big', logger }),
    /exceeds limit/,
  )
  assert.equal(logs.filter((l) => l.level === 'warn').length, 0, 'hard cap must warn-log nothing')
})

test('ssrTemplate: dev:true with large data and no routePath uses "?" fallback', () => {
  // Covers the opts.routePath ?? '?' branch inside the dev warning path.
  const { logger, logs } = captureLogger()
  ssrTemplate({ html: '', data: big, cssPath: '/a.css', jsPath: '/b.js', dev: true, logger })
  const warn = logs.find((l) => l.level === 'warn')
  assert.ok(warn, 'dev warning must fire')
  assert.equal(warn!.fields!.route, '?', 'route field must use "?" when routePath is omitted')
})

test('ssrTemplate: maxDataSize counts wire bytes, not UTF-16 code units', () => {
  // 250 CJK chars ≈ 759 UTF-8 bytes but only ~259 code units including JSON
  // syntax. A char-count cap would pass; the byte cap must throw.
  const cjk = 'あ'.repeat(250)
  const { logger } = captureLogger()
  assert.throws(
    () => ssrTemplate({ html: '', data: { x: cjk }, cssPath: '/a.css', jsPath: '/b.js', dev: false, maxDataSize: 600, routePath: '/big', logger }),
    /exceeds limit/,
  )
})

test('ssrTemplate: byte-count cap passes ASCII payloads under the same limit', () => {
  const ascii = 'a'.repeat(250)
  const html = ssrTemplate({ html: '', data: { x: ascii }, cssPath: '/a.css', jsPath: '/b.js', dev: false, maxDataSize: 600, routePath: '/big' })
  assert.ok(html.includes('application/json'), 'ASCII payload under the byte limit renders normally')
})

test('ssrTemplate: maxDataSize set with data under limit does not throw', () => {
  // Covers the false branch of the maxDataSize check: limit is set but
  // data is small enough — must return HTML, not throw.
  const html = ssrTemplate({ html: '<p>ok</p>', data: { x: 1 }, cssPath: '/a.css', jsPath: '/b.js', maxDataSize: 10000, routePath: '/small' })
  assert.ok(html.includes('<p>ok</p>'))
})