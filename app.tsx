import { useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_usePluginId,
  type PluginFileOpenerProps,
  type PluginFileOpenerSource,
} from "@get-bb/plugin-sdk/app";

const PDF_MIME_TYPE = "application/pdf";

type ViewerState =
  | { status: "loading" }
  | { status: "ready"; frameLoaded: boolean; url: string }
  | { status: "fallback" }
  | { status: "error"; message: string };

function buildPdfRouteUrl(
  pluginId: string,
  filePath: string,
  source: PluginFileOpenerSource,
): string | null {
  const params = new URLSearchParams();
  params.set("kind", source.kind);
  params.set("path", filePath);

  switch (source.kind) {
    case "workspace":
      if (source.environmentId !== null) {
        params.set("environmentId", source.environmentId);
      } else if (source.projectId !== null) {
        params.set("projectId", source.projectId);
        if (source.experimental_hostId) {
          params.set("hostId", source.experimental_hostId);
        }
      } else {
        return null;
      }
      break;
    case "thread-storage":
      if (source.threadId === null) return null;
      params.set("threadId", source.threadId);
      break;
    case "host":
      if (source.experimental_hostId) {
        params.set("hostId", source.experimental_hostId);
      } else if (source.threadId !== null) {
        params.set("threadId", source.threadId);
      } else {
        return null;
      }
      break;
  }

  return `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/file?${params.toString()}`;
}

function getBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/u).filter((segment) => segment.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : filePath;
}

function parseMimeType(contentType: string | null): string {
  return contentType ? contentType.split(";", 1)[0].trim().toLowerCase() : "";
}

async function preflightPdf(url: string, signal: AbortSignal): Promise<"ok" | "fallback"> {
  const response = await fetch(url, {
    method: "HEAD",
    credentials: "same-origin",
    signal,
  });

  if (response.status === 413) {
    return "fallback";
  }

  if (!response.ok) {
    throw new Error(`PDF request failed with status ${response.status}.`);
  }

  if (parseMimeType(response.headers.get("content-type")) !== PDF_MIME_TYPE) {
    throw new Error("The file response was not a PDF.");
  }

  return "ok";
}

function PdfNamedViewer({ path, source, Original }: PluginFileOpenerProps) {
  const pluginId = experimental_usePluginId();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ViewerState>({ status: "loading" });

  const fileName = useMemo(() => getBaseName(path), [path]);
  const fileUrl = useMemo(
    () => buildPdfRouteUrl(pluginId, path, source),
    [
      pluginId,
      path,
      source.environmentId,
      source.experimental_hostId,
      source.kind,
      source.projectId,
      source.threadId,
    ],
  );

  useEffect(() => {
    if (fileUrl === null) return;
    const controller = new AbortController();
    setState({ status: "loading" });

    preflightPdf(fileUrl, controller.signal)
      .then((outcome) => {
        if (controller.signal.aborted) return;
        if (outcome === "fallback") {
          setState({ status: "fallback" });
          return;
        }
        setState({ status: "ready", frameLoaded: false, url: fileUrl });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });

    return () => {
      controller.abort();
    };
  }, [attempt, fileUrl]);

  if (fileUrl === null || state.status === "fallback") {
    return <Original />;
  }

  if (state.status === "error") {
    return (
      <div className="flex h-full min-h-0 items-center justify-center p-6">
        <div className="max-w-md space-y-3 text-center" role="alert">
          <p className="text-sm text-destructive">Failed to load PDF: {state.message}</p>
          <button
            type="button"
            className="inline-flex h-8 items-center justify-center rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setAttempt((prev) => prev + 1)}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (state.status === "loading") {
    return (
      <div
        className="flex h-full min-h-0 items-center justify-center gap-2 text-sm text-muted-foreground"
        role="status"
        aria-label={`Loading ${fileName}`}
      >
        <Icon name="Spinner" className="size-4 animate-spin" aria-hidden="true" />
        Loading PDF…
      </div>
    );
  }

  return (
    <div className="relative h-full min-h-0 overflow-hidden bg-background">
      {state.frameLoaded ? null : (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-background text-sm text-muted-foreground"
          role="status"
          aria-label={`Rendering ${fileName}`}
        >
          <Icon name="Spinner" className="size-4 animate-spin" aria-hidden="true" />
          Rendering PDF…
        </div>
      )}
      <iframe
        src={state.url}
        title={fileName}
        className="block h-full w-full border-0"
        onLoad={() => {
          setState((prev) => (prev.status === "ready" ? { ...prev, frameLoaded: true } : prev));
        }}
        onError={() => {
          setState({
            status: "error",
            message: "The browser could not open the PDF viewer.",
          });
        }}
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "pdf",
    title: "PDF viewer (named save)",
    extensions: ["pdf"],
    component: PdfNamedViewer,
  });
});
