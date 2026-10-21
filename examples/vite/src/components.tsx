import type { PageData } from "@project-x15/rendering-engine";

export function Home({ data }: { data: Partial<PageData> }) {
  return (
    <main data-theme={String(data.theme ?? "light")}>
      <h1>X15 Vite example</h1>
      <p>Rendered in {String(data.mode ?? "unknown")} mode.</p>
      <a href="/show/42">Open show 42</a>
    </main>
  );
}

export function Show({ data }: { data: Partial<PageData> }) {
  return (
    <main data-theme={String(data.theme ?? "light")}>
      <h1>{String(data.title ?? "Show")}</h1>
      <p>Route param: {String(data.id ?? "unknown")}</p>
      <a href="/">Back homeee</a>
    </main>
  );
}
