# x-article-bookmarks

Export your **X (Twitter) bookmarked Articles** to Markdown.

This tool intentionally ignores non-Article bookmarks.

## Requirements

- Node.js 18+
- A browser session logged into X

## Install

```bash
npm install
```

## Run

```bash
npm start -- --out ./out --days-back 60
```

On first run, a Chromium window will open. Log into X if needed, then the script will:
- open https://x.com/i/bookmarks
- scroll to load up to `--days-back` (best-effort) and export up to `--max-articles`
- write one Markdown file per Article to `out/articles/`
- write `out/index.json` summarizing exported files

### Flags

- `--out` output directory (default `./out`)
- `--days-back` cutoff window (default `60`)
- `--max-articles` stop after N exports (default `500`)
- `--user-data-dir` persistent profile directory (default `./.user-data`)
- `--headless` (not recommended)

## Notes

- X is hostile to automation; this script uses a persistent browser profile and conservative scrolling.
- Some Articles may require extra waits; failures are logged and skipped.
