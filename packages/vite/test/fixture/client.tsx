import { h, hydrate } from 'preact'

const data = JSON.parse(document.getElementById('__DATA__')?.textContent ?? '{}')
const Home = () => (
  <main>
    <h1>Fixture</h1>
    <p>{String(data.route)}</p>
    <p>{String(data.mode)}</p>
  </main>
)

const root = document.getElementById('app')
if (root) {
  hydrate(<Home />, root)
  document.body.dataset.hydrated = 'yes'
}
