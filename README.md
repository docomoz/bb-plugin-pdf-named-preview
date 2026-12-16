# PDF Named Preview

A BB plugin that replaces BB's built-in `blob:`-based PDF preview with a direct same-origin PDF stream carrying RFC 6266 / RFC 5987 `Content-Disposition` headers, so saving or downloading a PDF from BB's side panel keeps its real file name instead of a random `blob:` UUID.

## Installation

Install from Git with semver tracking (recommended):

```sh
bb plugin install git:https://github.com/docomoz/bb-plugin-pdf-named-preview.git@^0.1.0
```

Or track `main`:

```sh
bb plugin install https://github.com/docomoz/bb-plugin-pdf-named-preview
```

Because BB's Automatic file-opener rule prefers user-installed plugins over bundled plugins, `pdf-named-preview` automatically handles `.pdf` files once installed. You can switch back anytime under **Settings → Files → File openers**.

## Why

BB's bundled `pdf-preview` plugin fetches PDFs via `fetch()` and passes a `blob:` URL to `<iframe>` because raw BB file endpoints send `Content-Security-Policy: sandbox allow-scripts`, which blocks the browser's built-in PDF viewer. Because `blob:` URLs carry no file name or `Content-Disposition` header, clicking **Save** or pressing **Cmd+S** / **Ctrl+S** suggests a random UUID (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.pdf`).

`pdf-named-preview` validates the PDF header (`%PDF-`) and serves the file directly from `/api/v1/plugins/pdf-named-preview/http/file` with:

- `Content-Type: application/pdf`
- `Content-Disposition: inline; filename="<ascii-fallback.pdf>"; filename*=UTF-8''<utf8-encoded-name.pdf>`
- `Content-Security-Policy: frame-ancestors 'self'`
- `Cache-Control: private, no-cache, max-age=0`
- `X-Content-Type-Options: nosniff`

## Features

- Preserves original file names (including UTF-8 and Cyrillic names, with clean ASCII transliteration fallback) when saving from the browser's native PDF viewer.
- Supports all BB file sources: `workspace`, `thread-storage`, and `host`.
- Streams local-host PDFs directly from disk with HTTP `Range` (`206 Partial Content`) support and no 25 MB size cap; reads remote-host PDFs via `bb.sdk.files.read`.
- Strictly verifies `%PDF-` magic bytes and root-directory containment so non-PDF files are never served without BB's sandbox CSP.

## Development

```sh
npm install
npm run typecheck
bb plugin build
bb plugin install .
```
