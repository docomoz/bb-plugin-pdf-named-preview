import { createReadStream } from "node:fs";
import { open as fsOpen, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Context } from "hono";

const PDF_MIME_TYPE = "application/pdf";
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const PDF_MAGIC_SCAN_BYTES = 1024;
const REMOTE_CACHE_TTL_MS = 10_000;
const REMOTE_CACHE_MAX_ENTRIES = 2;

type SourceKind = "workspace" | "host" | "thread-storage";

interface ParsedQuery {
  kind: SourceKind;
  filePath: string;
  environmentId: string | null;
  projectId: string | null;
  threadId: string | null;
  hostId: string | null;
  download: boolean;
}

interface ResolvedTarget {
  hostId: string;
  rootPath?: string;
  filePath: string;
  fileName: string;
}

interface CachedRemotePdf {
  bytes: Buffer;
  etag: string;
  modifiedAtMs?: number;
  expiresAtMs: number;
}

interface ByteRange {
  start: number;
  end: number;
}

const CYRILLIC_MAP: Record<string, string> = {
  А: "A", Б: "B", В: "V", Г: "G", Д: "D", Е: "E", Ё: "E", Ж: "Zh",
  З: "Z", И: "I", Й: "Y", К: "K", Л: "L", М: "M", Н: "N", О: "O",
  П: "P", Р: "R", С: "S", Т: "T", У: "U", Ф: "F", Х: "Kh", Ц: "Ts",
  Ч: "Ch", Ш: "Sh", Щ: "Shch", Ъ: "", Ы: "Y", Ь: "", Э: "E", Ю: "Yu", Я: "Ya",
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh",
  з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o",
  п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts",
  ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

class HttpProblem extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function optionalParam(c: Context, key: string): string | null {
  const value = c.req.query(key);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseQuery(c: Context): ParsedQuery {
  const rawKind = optionalParam(c, "kind");
  if (rawKind !== "workspace" && rawKind !== "host" && rawKind !== "thread-storage") {
    throw new HttpProblem(400, "Invalid or missing source kind.");
  }
  const filePath = optionalParam(c, "path");
  if (filePath === null || filePath.includes("\0")) {
    throw new HttpProblem(400, "Invalid or missing file path.");
  }
  return {
    kind: rawKind,
    filePath,
    environmentId: optionalParam(c, "environmentId"),
    projectId: optionalParam(c, "projectId"),
    threadId: optionalParam(c, "threadId"),
    hostId: optionalParam(c, "hostId"),
    download: optionalParam(c, "download") === "1",
  };
}

function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(p);
}

function parseRelativeSegments(rawPath: string): string[] {
  const normalized = rawPath.replace(/\\/gu, "/").replace(/^\/+/u, "");
  if (normalized.length === 0) {
    throw new HttpProblem(400, "File path must not be empty.");
  }
  const segments = normalized.split("/");
  const clean: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new HttpProblem(400, "Invalid relative file path.");
    }
    clean.push(segment);
  }
  return clean;
}

function joinRootedPath(rootPath: string, relativePath: string): string {
  const segments = parseRelativeSegments(relativePath);
  if (isWindowsPath(rootPath)) {
    return path.win32.join(rootPath, ...segments);
  }
  return path.posix.join(rootPath, ...segments);
}

function normalizeAbsoluteHostPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, "/");
  if (isWindowsPath(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = normalized.slice(2).replace(/^\/+/u, "");
    const segments = parseRelativeSegments(rest);
    return `${drive}\\${segments.join("\\")}`;
  }
  const trimmed = normalized.replace(/^\/+/u, "");
  const segments = parseRelativeSegments(trimmed);
  return `/${segments.join("/")}`;
}

export function extractSafeFileName(rawPath: string): string {
  const segments = rawPath.split(/[\\/]/u).filter((part) => part.length > 0);
  const rawBase = segments.length > 0 ? segments[segments.length - 1] : "document.pdf";
  const cleaned = rawBase
    .replace(/[\x00-\x1F\x7F]/gu, "")
    .replace(/[\\/]/gu, "_")
    .trim();
  if (cleaned.length === 0) return "document.pdf";
  return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
}

export function toAsciiFallbackFileName(fileName: string): string {
  let transliterated = "";
  for (const ch of fileName) {
    transliterated += CYRILLIC_MAP[ch] ?? ch;
  }
  const safe = transliterated
    .replace(/[^A-Za-z0-9._ -]/gu, "_")
    .replace(/\s+/gu, " ")
    .replace(/_+/gu, "_")
    .trim();
  if (safe.length === 0 || safe === ".pdf") {
    return "document.pdf";
  }
  return safe.toLowerCase().endsWith(".pdf") ? safe : `${safe}.pdf`;
}

export function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildContentDisposition(fileName: string, download: boolean): string {
  const disposition = download ? "attachment" : "inline";
  const asciiName = toAsciiFallbackFileName(fileName).replace(/["\\]/gu, "_");
  const utf8Name = encodeRfc5987(fileName);
  return `${disposition}; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`;
}

function hasPdfMagic(chunk: Uint8Array): boolean {
  const buf = Buffer.from(chunk.buffer, chunk.byteOffset, Math.min(chunk.byteLength, PDF_MAGIC_SCAN_BYTES));
  return buf.includes(PDF_MAGIC);
}

function parseByteRange(rangeHeader: string | undefined, sizeBytes: number): ByteRange | "unsatisfiable" | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(rangeHeader.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return "unsatisfiable";
  if (sizeBytes === 0) return "unsatisfiable";

  if (rawStart === "") {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return "unsatisfiable";
    const start = Math.max(0, sizeBytes - suffixLength);
    return { start, end: sizeBytes - 1 };
  }

  const start = Number.parseInt(rawStart, 10);
  const end = rawEnd === "" ? sizeBytes - 1 : Number.parseInt(rawEnd, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= sizeBytes || end < start) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(end, sizeBytes - 1) };
}

function buildPdfHeaders(args: {
  fileName: string;
  download: boolean;
  contentLength: number;
  etag?: string;
  modifiedAtMs?: number;
  contentRange?: string;
}): Headers {
  const headers = new Headers({
    "content-type": PDF_MIME_TYPE,
    "content-disposition": buildContentDisposition(args.fileName, args.download),
    "content-length": String(args.contentLength),
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-cache, max-age=0",
    "content-security-policy": "frame-ancestors 'self'",
  });
  if (args.etag) {
    headers.set("etag", args.etag);
  }
  if (args.modifiedAtMs !== undefined) {
    headers.set("last-modified", new Date(args.modifiedAtMs).toUTCString());
  }
  if (args.contentRange) {
    headers.set("content-range", args.contentRange);
  }
  return headers;
}

function streamLocalFile(filePath: string, range?: ByteRange): ReadableStream<Uint8Array> {
  const nodeStream = range
    ? createReadStream(filePath, { start: range.start, end: range.end })
    : createReadStream(filePath);

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      });
      nodeStream.on("end", () => {
        controller.close();
      });
      nodeStream.on("error", (err) => {
        controller.error(err);
      });
    },
    cancel() {
      nodeStream.destroy();
    },
  });
}

async function resolveTarget(bb: BbPluginApi, query: ParsedQuery, signal: AbortSignal): Promise<ResolvedTarget> {
  const fileName = extractSafeFileName(query.filePath);

  switch (query.kind) {
    case "workspace": {
      if (query.environmentId !== null) {
        const env = await bb.sdk.environments.get({
          environmentId: query.environmentId,
          signal,
        });
        if (!env.path) {
          throw new HttpProblem(404, "Environment has no workspace directory.");
        }
        return {
          hostId: env.hostId,
          rootPath: env.path,
          filePath: joinRootedPath(env.path, query.filePath),
          fileName,
        };
      }
      if (query.projectId !== null) {
        const project = await bb.sdk.projects.get({
          projectId: query.projectId,
          signal,
        });
        const source = query.hostId !== null
          ? project.sources.find((s) => s.hostId === query.hostId)
          : (project.sources.find((s) => s.isDefault) ?? project.sources[0]);
        if (!source) {
          throw new HttpProblem(404, "Project has no matching workspace source.");
        }
        return {
          hostId: source.hostId,
          rootPath: source.path,
          filePath: joinRootedPath(source.path, query.filePath),
          fileName,
        };
      }
      throw new HttpProblem(400, "Workspace source requires environmentId or projectId.");
    }

    case "thread-storage": {
      if (query.threadId === null) {
        throw new HttpProblem(400, "Thread-storage source requires threadId.");
      }
      const location = await bb.sdk.threads.storageLocation({
        threadId: query.threadId,
        signal,
      });
      return {
        hostId: location.hostId,
        rootPath: location.storageRootPath,
        filePath: joinRootedPath(location.storageRootPath, query.filePath),
        fileName,
      };
    }

    case "host": {
      let hostId = query.hostId;
      if (hostId === null) {
        if (query.threadId === null) {
          throw new HttpProblem(400, "Host source requires hostId or threadId.");
        }
        const thread = await bb.sdk.threads.get({
          threadId: query.threadId,
          signal,
        });
        if (thread.environmentId === null) {
          throw new HttpProblem(404, "Thread has no environment host.");
        }
        const env = await bb.sdk.environments.get({
          environmentId: thread.environmentId,
          signal,
        });
        hostId = env.hostId;
      }
      return {
        hostId,
        filePath: normalizeAbsoluteHostPath(query.filePath),
        fileName,
      };
    }
  }
}

async function tryServeFromLocalDisk(args: {
  target: ResolvedTarget;
  download: boolean;
  isHead: boolean;
  rangeHeader: string | undefined;
}): Promise<Response | null> {
  const { target, download, isHead, rangeHeader } = args;

  let resolvedPath = target.filePath;
  try {
    resolvedPath = await realpath(target.filePath);
    if (target.rootPath !== undefined) {
      const resolvedRoot = await realpath(target.rootPath);
      const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
      if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(rootWithSep)) {
        throw new HttpProblem(403, "File path escapes allowed root directory.");
      }
    }
  } catch (error) {
    if (error instanceof HttpProblem) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HttpProblem(404, "PDF file not found.");
    }
    return null;
  }

  let fileStat;
  try {
    fileStat = await stat(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HttpProblem(404, "PDF file not found.");
    }
    return null;
  }

  if (!fileStat.isFile()) {
    throw new HttpProblem(400, "Target path is not a regular file.");
  }

  // Verify the file actually contains a PDF header before serving without sandbox CSP.
  const handle = await fsOpen(resolvedPath, "r");
  try {
    const probeLength = Math.min(fileStat.size, PDF_MAGIC_SCAN_BYTES);
    const probe = Buffer.alloc(probeLength);
    if (probeLength > 0) {
      await handle.read(probe, 0, probeLength, 0);
    }
    if (!hasPdfMagic(probe)) {
      throw new HttpProblem(415, "The requested file is not a valid PDF document.");
    }
  } finally {
    await handle.close();
  }

  const sizeBytes = fileStat.size;
  const etag = `W/"${sizeBytes}-${Math.floor(fileStat.mtimeMs)}"`;
  const range = parseByteRange(rangeHeader, sizeBytes);

  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${sizeBytes}` },
    });
  }

  if (range !== null) {
    const chunkLength = range.end - range.start + 1;
    const headers = buildPdfHeaders({
      fileName: target.fileName,
      download,
      contentLength: chunkLength,
      etag,
      modifiedAtMs: fileStat.mtimeMs,
      contentRange: `bytes ${range.start}-${range.end}/${sizeBytes}`,
    });
    return new Response(isHead ? null : streamLocalFile(resolvedPath, range), {
      status: 206,
      headers,
    });
  }

  const headers = buildPdfHeaders({
    fileName: target.fileName,
    download,
    contentLength: sizeBytes,
    etag,
    modifiedAtMs: fileStat.mtimeMs,
  });
  return new Response(isHead ? null : streamLocalFile(resolvedPath), {
    status: 200,
    headers,
  });
}

export default function plugin(bb: BbPluginApi) {
  const remoteCache = new Map<string, CachedRemotePdf>();

  function pruneCache(nowMs: number) {
    for (const [key, entry] of remoteCache) {
      if (entry.expiresAtMs <= nowMs) {
        remoteCache.delete(key);
      }
    }
    while (remoteCache.size > REMOTE_CACHE_MAX_ENTRIES) {
      const oldestKey = remoteCache.keys().next().value;
      if (oldestKey === undefined) break;
      remoteCache.delete(oldestKey);
    }
  }

  bb.onDispose(() => {
    remoteCache.clear();
  });

  async function serveFromRemoteHost(args: {
    target: ResolvedTarget;
    download: boolean;
    isHead: boolean;
    rangeHeader: string | undefined;
    signal: AbortSignal;
  }): Promise<Response> {
    const { target, download, isHead, rangeHeader, signal } = args;
    const cacheKey = `${target.hostId}\0${target.rootPath ?? ""}\0${target.filePath}`;
    const nowMs = Date.now();
    pruneCache(nowMs);

    let cached = remoteCache.get(cacheKey);
    if (cached === undefined || cached.expiresAtMs <= nowMs) {
      const result = await bb.sdk.files.read({
        hostId: target.hostId,
        path: target.filePath,
        ...(target.rootPath !== undefined ? { rootPath: target.rootPath } : {}),
        signal,
      });

      const bytes = result.contentEncoding === "base64"
        ? Buffer.from(result.content, "base64")
        : Buffer.from(result.content, "utf8");

      if (!hasPdfMagic(bytes)) {
        throw new HttpProblem(415, "The requested file is not a valid PDF document.");
      }

      cached = {
        bytes,
        etag: `"${result.sha256}"`,
        modifiedAtMs: result.modifiedAtMs,
        expiresAtMs: nowMs + REMOTE_CACHE_TTL_MS,
      };
      remoteCache.set(cacheKey, cached);
      pruneCache(nowMs);
    }

    const sizeBytes = cached.bytes.byteLength;
    const range = parseByteRange(rangeHeader, sizeBytes);

    if (range === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${sizeBytes}` },
      });
    }

    if (range !== null) {
      const slice = cached.bytes.subarray(range.start, range.end + 1);
      const headers = buildPdfHeaders({
        fileName: target.fileName,
        download,
        contentLength: slice.byteLength,
        etag: cached.etag,
        modifiedAtMs: cached.modifiedAtMs,
        contentRange: `bytes ${range.start}-${range.end}/${sizeBytes}`,
      });
      return new Response(isHead ? null : Uint8Array.from(slice), {
        status: 206,
        headers,
      });
    }

    const headers = buildPdfHeaders({
      fileName: target.fileName,
      download,
      contentLength: sizeBytes,
      etag: cached.etag,
      modifiedAtMs: cached.modifiedAtMs,
    });
    return new Response(
      isHead ? null : Uint8Array.from(cached.bytes),
      { status: 200, headers },
    );
  }

  async function handleFileRequest(c: Context, isHead: boolean): Promise<Response> {
    try {
      const query = parseQuery(c);
      const target = await resolveTarget(bb, query, c.req.raw.signal);
      const caller = typeof bb.http.experimental_caller === "function"
        ? bb.http.experimental_caller(c)
        : null;
      const rangeHeader = c.req.header("range");

      if (
        caller !== null &&
        caller.kind === "owner" &&
        caller.serverHostId !== null &&
        caller.serverHostId === target.hostId
      ) {
        const localResponse = await tryServeFromLocalDisk({
          target,
          download: query.download,
          isHead,
          rangeHeader,
        });
        if (localResponse !== null) {
          return localResponse;
        }
      }

      return await serveFromRemoteHost({
        target,
        download: query.download,
        isHead,
        rangeHeader,
        signal: c.req.raw.signal,
      });
    } catch (error) {
      if (error instanceof HttpProblem) {
        return c.json({ ok: false, error: error.message }, error.status as 400 | 403 | 404 | 413 | 415 | 500);
      }
      const message = error instanceof Error ? error.message : String(error);
      const lower = message.toLowerCase();
      if (lower.includes("file_too_large") || lower.includes("exceeds the")) {
        return c.json({ ok: false, error: message }, 413);
      }
      if (lower.includes("not found") || lower.includes("enoent")) {
        return c.json({ ok: false, error: message }, 404);
      }
      bb.log.warn(`Failed to serve PDF: ${message}`);
      return c.json({ ok: false, error: message }, 500);
    }
  }

  bb.http.route("GET", "/file", (c) => handleFileRequest(c, false), { auth: "local" });
  bb.http.route("HEAD", "/file", (c) => handleFileRequest(c, true), { auth: "local" });
}
