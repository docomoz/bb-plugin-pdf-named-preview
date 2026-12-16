When you open a PDF in BB's side panel and click Save or press Cmd+S / Ctrl+S, browsers normally offer a random UUID instead of the real file name because the default preview loads PDFs through a `blob:` URL. PDF Named Preview serves verified PDFs over a same-origin HTTP route with `Content-Disposition` headers so the browser's built-in PDF viewer keeps the original file name.

## What you get

- Original file names preserved when saving or downloading from the browser's native PDF toolbar, including UTF-8 and non-Latin names (with an ASCII transliteration fallback for legacy clients).
- Automatic selection for `.pdf` files as soon as the plugin is installed, with one-click switching back anytime under **Settings → Files → File openers** or via right-click **Open with**.
- Support for every BB file source: workspace files, thread storage, and absolute host paths.
- Direct disk streaming with HTTP `Range` (`206 Partial Content`) support for local-host PDFs of any size, plus `bb.sdk.files.read` fallback for remote hosts.

## How it works

The plugin registers a `.pdf` file opener and a local-authenticated route at `/api/v1/plugins/pdf-named-preview/http/file`. Before serving any file without BB's sandbox CSP, the server verifies `%PDF-` header bytes and enforces root-directory containment. Valid PDFs are returned with `Content-Type: application/pdf`, `Content-Disposition: inline; filename="..."; filename*=UTF-8''...`, `Content-Security-Policy: frame-ancestors 'self'`, and `Cache-Control: private, no-cache, max-age=0`.

## Requirements

No external services, accounts, API keys, or extra binaries are required. Everything runs inside your existing BB server and uses your browser's built-in PDF viewer.
