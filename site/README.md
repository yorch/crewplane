# Crewplane website

Astro + Starlight, deployed to GitHub Pages by `.github/workflows/pages.yml`.

```sh
cd site && bun install --frozen-lockfile
bun run dev       # syncs docs, serves with hot reload
bun run build     # static output in dist/
```

If code blocks in the docs lose their style after a change to `expressiveCode` in `astro.config.mjs`, delete `node_modules/.astro` and build again: rendered pages are cached there.

- **Docs are not duplicated.** `scripts/sync-docs.ts` generates the Starlight pages from `../docs/*.md` at build time (title from the first heading, links rewritten) into a gitignored directory. Edit `docs/`, never the generated pages. Publish another doc by adding a row to `PAGES` and the sidebar in `astro.config.mjs`.
- **Colours and type come from the dashboard.** Both style sheets import `src/engine/dashboard/theme.css`; use its tokens and add no raw colours. `public/fonts/` holds the Commit Mono and Spline Sans files that `src/engine/dashboard/fonts.css` embeds, with their licenses. The site always uses the default theme, Crewplane.
- **Generated files are committed.** The commands below need the root dependencies (`bun install` at the repo root) and Playwright Chromium. None of them starts a real agent or calls a provider.

| Command (in `site/`)                                   | Writes                | Run it when                                                                          |
| ------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------ |
| `bun run shots`                                        | `public/shots/*.webp` | The dashboard changes. Photographs `scripts/dashboard-demo.ts`, an invented project. |
| `bun run og`                                           | `public/og.png`       | `scripts/og.html`, its source, changes. PNG, because link previews need it.          |
| `bun run --cwd .. build && bun scripts/record-demo.ts` | `public/demo.cast`    | CLI output changes. Records the compiled binary with the synthetic test harness.     |
