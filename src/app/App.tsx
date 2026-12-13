import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { AnalysisClient } from "../lib/analysisClient";
import type { AnalysisClientHandlers } from "../lib/analysisClient";
import { DEFAULT_OPTIONS } from "../types/analysis";
import type { AnalysisProgress, AnalysisResult } from "../types/analysis";
import type { AudioEvent } from "../types/audio";
import type { ClipRequestResult } from "../types/worker";
import { findAnalysisForFile, saveAnalysis } from "../storage/results";
import { EMPTY_STATUS } from "../offline/constants";
import type { DemoController } from "./demo";
import type { RecordingInfo } from "./types";
import { useOffline } from "./useOffline";
import type { OfflineView } from "./useOffline";
import { useClipCache } from "./useClipCache";
import { HomeScreen } from "../components/HomeScreen";
import type { PendingChoice } from "../components/HomeScreen";
import { AnalyzingScreen } from "../components/AnalyzingScreen";
import { ResultsScreen } from "../components/ResultsScreen";
import { ErrorScreen } from "../components/ErrorScreen";
import { PlayerSheet } from "../components/PlayerSheet";

type View =
  | { kind: "home" }
  | { kind: "analyzing"; recording: RecordingInfo }
  | { kind: "results"; recording: RecordingInfo; result: AnalysisResult }
  | { kind: "error"; recording: RecordingInfo | null; message: string };

const DEMO_OFFLINE: OfflineView = {
  kind: "ready",
  status: {
    ...EMPTY_STATUS,
    workerActive: true,
    controlled: true,
    assetsCached: true,
    ready: true,
  },
};

export function App() {
  const offline = useOffline();
  const [view, setView] = useState<View>({ kind: "home" });
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  const [liveEvents, setLiveEvents] = useState<AudioEvent[]>([]);
  const [pending, setPending] = useState<PendingChoice | null>(null);
  const [sheetEvent, setSheetEvent] = useState<AudioEvent | null>(null);
  const [decodeSec, setDecodeSec] = useState(0);
  const [demo, setDemo] = useState<DemoController | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<File | null>(null);
  const recordingRef = useRef<RecordingInfo | null>(null);
  const clientRef = useRef<AnalysisClient | null>(null);
  const demoRef = useRef<DemoController | null>(null);
  const isDemoRef = useRef(false);
  const sessionRef = useRef(0);
  const pickRef = useRef(0);

  const requestClip = useCallback(
    (startSec: number, endSec: number): Promise<ClipRequestResult> => {
      if (isDemoRef.current) {
        const controller = demoRef.current;
        if (!controller) {
          return Promise.reject(new Error("Demo mode is not ready."));
        }
        return controller.requestClip(startSec, endSec);
      }
      const file = fileRef.current;
      if (!file) {
        return Promise.reject(
          new Error("The recording is no longer available. Select it again."),
        );
      }
      if (!clientRef.current) clientRef.current = new AnalysisClient();
      return clientRef.current.requestClip(file, startSec, endSec);
    },
    [],
  );

  const { clips, ensureClip, clear: clearClips } = useClipCache(requestClip);

  const makeHandlers = useCallback(
    (source: "real" | "demo", session: number): AnalysisClientHandlers => ({
      onReady: (info) => {
        if (sessionRef.current !== session) return;
        setDecodeSec(info.durationSec);
      },
      onProgress: (next) => {
        if (sessionRef.current !== session) return;
        setProgress(next);
      },
      onEvent: (event) => {
        if (sessionRef.current !== session) return;
        setLiveEvents((current) => [...current, event]);
      },
      onResult: (result) => {
        if (sessionRef.current !== session) return;
        setProgress(null);
        setLiveEvents([]);
        const recording =
          recordingRef.current ?? {
            name: result.fileName,
            size: result.fileSize,
            lastModified: Date.now(),
            durationSec: result.durationSec,
          };
        recordingRef.current = recording;
        setView({ kind: "results", recording, result });
        if (source === "real") void saveAnalysis(result);
        if (source === "demo" && demoRef.current?.openFirstEvent) {
          const featured = demoRef.current.featuredEventId;
          setSheetEvent(
            result.events.find((event) => event.id === featured) ??
              result.events[0] ??
              null,
          );
        }
      },
      onError: (message) => {
        if (sessionRef.current !== session) return;
        setProgress(null);
        setLiveEvents([]);
        setView({
          kind: "error",
          recording: recordingRef.current,
          message,
        });
      },
      onCancelled: () => {
        if (sessionRef.current !== session) return;
        setProgress(null);
        setLiveEvents([]);
        setView({ kind: "home" });
      },
    }),
    [],
  );

  // The demo module is only fetched when the URL asks for it.
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has("demo")) return;
    isDemoRef.current = true;
    let cancelled = false;
    let controller: DemoController | null = null;

    void import("./demo")
      .then(({ createDemo }) => {
        if (cancelled) return;
        controller = createDemo();
        demoRef.current = controller;
        setDemo(controller);
      })
      .catch((error: unknown) => {
        console.warn("Demo mode could not be loaded", error);
      });

    return () => {
      cancelled = true;
      controller?.dispose();
    };
  }, []);

  const beginAnalysis = useCallback(
    (file: File, recording: RecordingInfo) => {
      const session = sessionRef.current + 1;
      sessionRef.current = session;
      clearClips();
      fileRef.current = file;
      recordingRef.current = recording;
      isDemoRef.current = false;
      setDecodeSec(recording.durationSec ?? 0);
      setProgress(null);
      setLiveEvents([]);
      setSheetEvent(null);
      setPending(null);
      setView({ kind: "analyzing", recording });

      const client = clientRef.current ?? new AnalysisClient();
      clientRef.current = client;
      client.analyze(file, DEFAULT_OPTIONS, makeHandlers("real", session));
    },
    [clearClips, makeHandlers],
  );

  const beginDemo = useCallback(
    (controller: DemoController) => {
      const session = sessionRef.current + 1;
      sessionRef.current = session;
      clearClips();
      fileRef.current = null;
      isDemoRef.current = true;
      recordingRef.current = controller.recording;
      setDecodeSec(controller.recording.durationSec ?? 0);
      setProgress(null);
      setLiveEvents([]);
      setSheetEvent(null);
      setPending(null);
      setView({ kind: "analyzing", recording: controller.recording });
      controller.start(makeHandlers("demo", session));
    },
    [clearClips, makeHandlers],
  );

  useEffect(() => {
    if (!demo) return;
    if (demo.step === "home") return;
    const delay = demo.step === "auto" ? 2200 : 320;
    const timer = window.setTimeout(() => beginDemo(demo), delay);
    return () => window.clearTimeout(timer);
  }, [demo, beginDemo]);

  const handlePickedFile = useCallback(
    async (file: File) => {
      const pick = pickRef.current + 1;
      pickRef.current = pick;
      const recording: RecordingInfo = {
        name: file.name,
        size: file.size,
        lastModified: file.lastModified,
      };
      fileRef.current = file;
      recordingRef.current = recording;

      const previous = await findAnalysisForFile(recording);
      if (pick !== pickRef.current) return;
      if (previous) {
        setPending({ recording, previous });
        setSheetEvent(null);
        setView({ kind: "home" });
        return;
      }
      beginAnalysis(file, recording);
    },
    [beginAnalysis],
  );

  const requestSample = useCallback(async () => {
    try {
      const url = `${import.meta.env.BASE_URL}demo/night-sample-1min.m4a`;
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      await handlePickedFile(new File([blob], "night-sample-1min.m4a", { type: "audio/mp4" }));
    } catch (error) {
      setView({
        kind: "error",
        recording: null,
        message: `The sample recording could not be loaded (${(error as Error).message}).`,
      });
    }
  }, [handlePickedFile]);

  const requestFile = useCallback(() => {
    if (demo) {
      beginDemo(demo);
      return;
    }
    inputRef.current?.click();
  }, [demo, beginDemo]);

  const handleFileInput = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      // Allow picking the same recording twice in a row.
      event.target.value = "";
      if (file) void handlePickedFile(file);
    },
    [handlePickedFile],
  );

  const cancelAnalysis = useCallback(() => {
    sessionRef.current += 1;
    if (isDemoRef.current) demoRef.current?.stop();
    else clientRef.current?.cancel();
    setProgress(null);
    setLiveEvents([]);
    setSheetEvent(null);
    setView({ kind: "home" });
  }, []);

  const goHome = useCallback(() => {
    sessionRef.current += 1;
    if (isDemoRef.current) demoRef.current?.stop();
    clearClips();
    setProgress(null);
    setLiveEvents([]);
    setSheetEvent(null);
    setPending(null);
    setView({ kind: "home" });
  }, [clearClips]);

  const openPrevious = useCallback(() => {
    if (!pending) return;
    sessionRef.current += 1;
    clearClips();
    recordingRef.current = pending.recording;
    setDecodeSec(pending.recording.durationSec ?? pending.previous.durationSec);
    setProgress(null);
    setLiveEvents([]);
    setSheetEvent(null);
    setView({
      kind: "results",
      recording: pending.recording,
      result: pending.previous,
    });
    setPending(null);
  }, [pending, clearClips]);

  const analyzeAgain = useCallback(() => {
    const file = fileRef.current;
    if (!pending || !file) return;
    const { recording } = pending;
    setPending(null);
    beginAnalysis(file, recording);
  }, [pending, beginAnalysis]);

  useEffect(
    () => () => {
      clientRef.current?.dispose();
      demoRef.current?.dispose();
    },
    [],
  );

  const offlineState: OfflineView = demo ? DEMO_OFFLINE : offline.state;

  return (
    <div className="app">
      {view.kind !== "results" ? (
        <div className="registration" aria-hidden="true" />
      ) : null}

      {view.kind === "home" ? (
        <HomeScreen
          offline={offlineState}
          demo={Boolean(demo)}
          onRetryOffline={offline.retry}
          onSelectRecording={requestFile}
          onSelectSample={() => void requestSample()}
          pending={pending}
          onOpenPrevious={openPrevious}
          onAnalyzeAgain={analyzeAgain}
          onDismissPending={() => {
            setPending(null);
            requestFile();
          }}
        />
      ) : null}

      {view.kind === "analyzing" ? (
        <AnalyzingScreen
          recording={view.recording}
          progress={progress}
          events={liveEvents}
          totalSecFallback={decodeSec}
          onCancel={cancelAnalysis}
        />
      ) : null}

      {view.kind === "results" ? (
        <ResultsScreen
          result={view.result}
          onNewRecording={goHome}
          onOpenEvent={setSheetEvent}
        />
      ) : null}

      {view.kind === "error" ? (
        <ErrorScreen
          message={view.message}
          fileName={view.recording?.name}
          onTryAnotherFile={demo ? goHome : requestFile}
          onHome={goHome}
        />
      ) : null}

      {sheetEvent && view.kind === "results" ? (
        <PlayerSheet
          event={sheetEvent}
          clips={clips}
          ensureClip={ensureClip}
          onClose={() => setSheetEvent(null)}
        />
      ) : null}

      <input
        ref={inputRef}
        className="sr-only"
        type="file"
        accept="audio/*,.m4a,.wav,.mp3,.mp4"
        onChange={handleFileInput}
        tabIndex={-1}
        aria-label="Select an audio recording"
      />
    </div>
  );
}
