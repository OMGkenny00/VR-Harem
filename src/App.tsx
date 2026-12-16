import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  CheckSquare,
  FolderUp,
  Glasses,
  Layers,
  Loader2,
  Monitor,
  ScanEye,
  Square,
  Trash2,
} from 'lucide-react';
import {
  SanctuaryViewport,
  SanctuaryViewportHandle,
} from './components/SanctuaryViewport';
import {
  deleteStoredModel,
  importModelFiles,
  isModelPreloaded,
  listStoredModels,
  mergeStoredModels,
} from './engine/modelStorage';
import {
  ImportedModelSummary,
  INITIAL_ROOM_STATE,
  RoomState,
  XrSupportStatus,
} from './types/sanctuary';

export default function App() {
  const [library, setLibrary] = useState<ImportedModelSummary[]>([]);
  const [selectedForMerge, setSelectedForMerge] = useState<string[]>([]);
  const [room, setRoom] = useState<RoomState>(INITIAL_ROOM_STATE);
  const [useMixedReality, setUseMixedReality] = useState(false);

  const [startLoading, setStartLoading] = useState(false);
  const [awaitingGesture, setAwaitingGesture] = useState(false);
  const [startProgress, setStartProgress] = useState(0);
  const [startMessage, setStartMessage] = useState('Preparing VR Sanctuary...');

  const [importing, setImporting] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [statusProgress, setStatusProgress] = useState<number>(0);

  const [readyIds, setReadyIds] = useState<Record<string, boolean>>({});
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [xrStatus, setXrStatus] = useState<XrSupportStatus>({
    vrSupported: false,
    arSupported: false,
    checked: false,
    activeMode: 'none',
  });

  const viewportRef = useRef<SanctuaryViewportHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const startCancelRef = useRef(false);

  const refreshLibrary = useCallback(async () => {
    const list = await listStoredModels();
    setLibrary(list);
    setReadyIds((prev) => {
      const next: Record<string, boolean> = {};
      for (const item of list) {
        if (prev[item.id] || isModelPreloaded(item.id)) {
          next[item.id] = true;
        }
      }
      return next;
    });
    return list;
  }, []);

  useEffect(() => {
    void refreshLibrary();
  }, [refreshLibrary]);

  const handleFilesSelected = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setImporting(true);
    setErrorNotice(null);
    setStatusNotice('Unpacking files...');
    setStatusProgress(6);
    try {
      const added = await importModelFiles(files, (msg, pct) => {
        setStatusNotice(msg);
        if (pct !== undefined) {
          setStatusProgress(Math.min(98, Math.round(pct)));
        }
      });
      if (added.length === 0) {
        setErrorNotice(
          'No VRM, GLB, or FBX character models were found inside that file.'
        );
      } else {
        setStatusProgress(100);
        await refreshLibrary();
      }
    } catch {
      setErrorNotice(
        'Could not read that file. Supported formats: .vrm, .unitypackage, .glb, .gltf, .fbx.'
      );
    } finally {
      setImporting(false);
      setStatusNotice(null);
      setStatusProgress(0);
      e.target.value = '';
    }
  };

  const handleDeleteModel = async (id: string) => {
    await deleteStoredModel(id);
    setSelectedForMerge((prev) => prev.filter((x) => x !== id));
    setReadyIds((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    await refreshLibrary();
  };

  const toggleMergeSelect = (id: string) => {
    setSelectedForMerge((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleMergeSelected = async () => {
    if (selectedForMerge.length < 2) return;
    setImporting(true);
    setErrorNotice(null);
    setStatusNotice('Merging models...');
    setStatusProgress(45);
    try {
      await mergeStoredModels(selectedForMerge);
      setSelectedForMerge([]);
      setStatusProgress(100);
      await refreshLibrary();
    } catch {
      setErrorNotice('Could not merge the selected models.');
    } finally {
      setImporting(false);
      setStatusNotice(null);
      setStatusProgress(0);
    }
  };

  const handleStartVr = async () => {
    if (startLoading || importing) return;
    setErrorNotice(null);
    startCancelRef.current = false;
    const mode = useMixedReality ? 'ar' : 'vr';

    setAwaitingGesture(false);
    setStartLoading(true);
    setStartProgress(6);
    setStartMessage(
      useMixedReality
        ? 'Preparing Mixed Reality sanctuary...'
        : 'Preparing VR Room sanctuary...'
    );

    // Let React render the loading screen before compiling environment & models
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    if (startCancelRef.current) {
      setStartLoading(false);
      return;
    }

    const ok = await viewportRef.current?.prepareForStart(
      mode,
      library.map((m) => m.id),
      (msg, pct) => {
        if (startCancelRef.current) return;
        setStartMessage(msg);
        if (pct !== undefined) setStartProgress(pct);
      },
      (id) => {
        setReadyIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
      },
      () => startCancelRef.current
    );

    if (!ok || startCancelRef.current) {
      setStartLoading(false);
      return;
    }

    setStartProgress(100);
    setStartMessage(
      useMixedReality ? 'Entering Mixed Reality...' : 'Entering VR...'
    );

    const res = await viewportRef.current?.startVrSession(mode);
    if (res === 'started') {
      setStartLoading(false);
      setAwaitingGesture(false);
    } else if (res === 'needs_gesture') {
      setAwaitingGesture(true);
      setStartMessage('All avatars & room are loaded and ready.');
    } else if (
      res === 'unsupported' &&
      !xrStatus.vrSupported &&
      !xrStatus.arSupported
    ) {
      setErrorNotice(null);
      await viewportRef.current?.startVrSession('desktop_sim');
      setStartLoading(false);
      setAwaitingGesture(false);
    } else {
      setStartLoading(false);
      setAwaitingGesture(false);
    }
  };

  const handleStartPreview = async () => {
    if (startLoading || importing) return;
    setErrorNotice(null);
    startCancelRef.current = false;

    setAwaitingGesture(false);
    setStartLoading(true);
    setStartProgress(6);
    setStartMessage('Preparing 3D Preview Sanctuary...');

    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    if (startCancelRef.current) {
      setStartLoading(false);
      return;
    }

    const ok = await viewportRef.current?.prepareForStart(
      'desktop_sim',
      library.map((m) => m.id),
      (msg, pct) => {
        if (startCancelRef.current) return;
        setStartMessage(msg);
        if (pct !== undefined) setStartProgress(pct);
      },
      (id) => {
        setReadyIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
      },
      () => startCancelRef.current
    );

    if (!ok || startCancelRef.current) {
      setStartLoading(false);
      return;
    }

    setStartProgress(100);
    setStartMessage('Opening 3D Preview...');
    await viewportRef.current?.startVrSession('desktop_sim');
    setStartLoading(false);
    setAwaitingGesture(false);
  };

  const handleEnterReadySession = async () => {
    const mode = useMixedReality ? 'ar' : 'vr';
    setErrorNotice(null);
    const res = await viewportRef.current?.startVrSession(mode);
    if (res === 'started' || res === 'unsupported' || res === 'failed') {
      setStartLoading(false);
      setAwaitingGesture(false);
    }
  };

  const handleCancelStart = () => {
    startCancelRef.current = true;
    setStartLoading(false);
    setAwaitingGesture(false);
  };

  const inSession = xrStatus.activeMode !== 'none';

  return (
    <main className="relative w-screen h-screen overflow-hidden bg-[#0e1017]">
      <SanctuaryViewport
        ref={viewportRef}
        library={library}
        room={room}
        onRoomChange={setRoom}
        onTriggerImport={() => fileInputRef.current?.click()}
        onXrStatusChange={setXrStatus}
        onErrorNotice={setErrorNotice}
      />

      <input
        ref={fileInputRef}
        type="file"
        accept=".vrm,.unitypackage,.glb,.gltf,.fbx,.png,.jpg,.jpeg,.tga,.psd"
        multiple
        onChange={handleFilesSelected}
        className="hidden"
      />

      {startLoading && !inSession && (
        <div className="fixed inset-0 z-30 flex items-center justify-center bg-[#090b12] p-6">
          <div className="w-full max-w-md rounded-2xl bg-[#111522] border border-white/12 p-8 shadow-2xl space-y-6 text-center">
            <div className="space-y-2">
              <div className="mx-auto w-12 h-12 rounded-2xl bg-rose-600/20 border border-rose-500/40 flex items-center justify-center text-rose-400">
                {awaitingGesture ? (
                  useMixedReality ? (
                    <ScanEye className="w-6 h-6" />
                  ) : (
                    <Glasses className="w-6 h-6" />
                  )
                ) : (
                  <Loader2 className="w-6 h-6 animate-spin" />
                )}
              </div>
              <h1 className="font-display text-2xl font-bold tracking-tight text-white">
                {awaitingGesture ? 'Ready to Enter' : 'Loading Sanctuary'}
              </h1>
              <p className="text-xs text-slate-400">
                {awaitingGesture
                  ? 'Tap below to launch your headset session immediately'
                  : 'Preparing 3D environment, shaders, and saved VR avatars'}
              </p>
            </div>

            <div className="space-y-2.5 text-left">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-300 font-medium truncate pr-3">
                  {startMessage}
                </span>
                <span className="font-mono text-sky-400 font-semibold shrink-0">
                  {startProgress}%
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-rose-500 to-sky-400 transition-all duration-200"
                  style={{ width: `${Math.max(4, Math.min(100, startProgress))}%` }}
                />
              </div>
            </div>

            {awaitingGesture ? (
              <div className="space-y-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => void handleEnterReadySession()}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-rose-600 hover:bg-rose-500 px-6 py-3.5 text-sm font-semibold text-white transition-colors cursor-pointer"
                >
                  {useMixedReality ? (
                    <ScanEye className="w-4 h-4" />
                  ) : (
                    <Glasses className="w-4 h-4" />
                  )}
                  <span>
                    {useMixedReality ? 'Enter Mixed Reality' : 'Enter VR Room'}
                  </span>
                </button>
                <div className="flex items-center justify-between text-xs pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setStartLoading(false);
                      setAwaitingGesture(false);
                      void viewportRef.current?.startVrSession('desktop_sim');
                    }}
                    className="text-slate-300 hover:text-white underline cursor-pointer"
                  >
                    Open VR Preview without headset
                  </button>
                  <button
                    type="button"
                    onClick={handleCancelStart}
                    className="text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    Back
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleCancelStart}
                className="text-xs text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      )}

      {!startLoading && !inSession && (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-[#090b12]/65 backdrop-blur-sm p-6">
          <div className="w-full max-w-md rounded-2xl bg-[#111522]/95 border border-white/12 p-7 shadow-2xl space-y-6 text-center">
            <div className="space-y-2">
              <h1 className="font-display text-3xl font-bold tracking-tight text-white">
                Roommate Sanctuary VR
              </h1>
              <p className="text-sm text-slate-400">
                Import your VRM or .unitypackage avatars here, then press Start
                to load and enter VR.
              </p>
            </div>

            <div className="space-y-3">
              <button
                type="button"
                disabled={importing || startLoading}
                onClick={() => void handleStartVr()}
                className="w-full inline-flex items-center justify-center gap-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 disabled:opacity-60 px-6 py-4 text-base font-semibold text-white transition-colors cursor-pointer"
              >
                {useMixedReality ? (
                  <ScanEye className="w-5 h-5" />
                ) : (
                  <Glasses className="w-5 h-5" />
                )}
                <span>Start</span>
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setUseMixedReality(false)}
                  className={`rounded-lg py-2 text-xs font-semibold border transition-colors cursor-pointer ${
                    !useMixedReality
                      ? 'bg-white text-slate-950 border-white'
                      : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10'
                  }`}
                >
                  VR Room
                </button>
                <button
                  type="button"
                  onClick={() => setUseMixedReality(true)}
                  className={`rounded-lg py-2 text-xs font-semibold border transition-colors cursor-pointer ${
                    useMixedReality
                      ? 'bg-sky-500 text-slate-950 border-sky-400'
                      : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10'
                  }`}
                >
                  Mixed Reality (MR)
                </button>
              </div>

              <button
                type="button"
                disabled={importing || startLoading}
                onClick={() => void handleStartPreview()}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-white/8 hover:bg-white/14 border border-white/12 disabled:opacity-60 px-4 py-2.5 text-xs font-semibold text-slate-200 transition-colors cursor-pointer"
              >
                <Monitor className="w-4 h-4 text-sky-400" />
                <span>Preview in Window (Desktop / Mouse)</span>
              </button>
            </div>

            <div className="border-t border-white/10 pt-5 space-y-3 text-left">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-300">
                  Avatar Library ({library.length})
                </span>
                <div className="flex items-center gap-1.5">
                  {selectedForMerge.length >= 2 && (
                    <button
                      type="button"
                      disabled={importing}
                      onClick={() => void handleMergeSelected()}
                      className="inline-flex items-center gap-1 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 px-2.5 py-1.5 text-xs font-semibold text-white transition-colors cursor-pointer"
                    >
                      <Layers className="w-3.5 h-3.5" />
                      <span>Merge ({selectedForMerge.length})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 hover:bg-white/15 px-3 py-1.5 text-xs font-semibold text-white transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <FolderUp className="w-3.5 h-3.5" />
                    <span>
                      {importing ? 'Importing...' : 'Import VRM / .unitypackage'}
                    </span>
                  </button>
                </div>
              </div>

              {statusNotice && (
                <div className="rounded-xl bg-sky-950/60 border border-sky-500/35 px-3.5 py-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs text-sky-100">
                    <span className="truncate font-medium">{statusNotice}</span>
                    <span className="font-mono text-sky-300 font-semibold shrink-0">
                      {statusProgress}%
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-sky-950">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-sky-400 to-emerald-400 transition-all duration-150"
                      style={{
                        width: `${Math.max(4, Math.min(100, statusProgress))}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {library.length > 0 && (
                <div className="max-h-40 overflow-y-auto thin-scroll space-y-1.5 pr-1">
                  {library.map((item) => {
                    const checked = selectedForMerge.includes(item.id);
                    const isReady = Boolean(readyIds[item.id]);
                    return (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-white/5 border border-white/8 px-3 py-2 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => toggleMergeSelect(item.id)}
                          className="text-slate-400 hover:text-white cursor-pointer shrink-0"
                          title="Select to merge multiple models into one"
                        >
                          {checked ? (
                            <CheckSquare className="w-4 h-4 text-sky-400" />
                          ) : (
                            <Square className="w-4 h-4" />
                          )}
                        </button>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <p className="font-medium text-slate-100 truncate">
                              {item.name}
                            </p>
                            {isReady && (
                              <span
                                title="Loaded & ready for instant VR spawn"
                                className="inline-flex shrink-0"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-400 truncate">
                            {item.format.toUpperCase()}
                            {item.mergedCount > 1
                              ? ` · ${item.mergedCount} merged`
                              : ''}
                            {isReady ? ' · Ready for VR' : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteModel(item.id)}
                          className="p-1 text-slate-400 hover:text-rose-400 transition-colors cursor-pointer shrink-0"
                          aria-label={`Remove ${item.name}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {errorNotice && (
              <div className="rounded-xl bg-rose-950/60 border border-rose-500/40 px-3.5 py-2.5 text-xs text-rose-100 space-y-2">
                <p>{errorNotice}</p>
                <button
                  type="button"
                  onClick={() => {
                    setErrorNotice(null);
                    void viewportRef.current?.startVrSession('desktop_sim');
                  }}
                  className="underline text-rose-200 hover:text-white font-semibold cursor-pointer"
                >
                  Open VR Preview without headset
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {xrStatus.activeMode === 'desktop_sim' && (
        <div className="fixed top-4 right-4 z-20 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void viewportRef.current?.exitSession()}
            className="rounded-lg bg-[#0d1019]/90 hover:bg-slate-800 border border-white/15 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
          >
            Exit Preview (M toggles left menu)
          </button>
        </div>
      )}
    </main>
  );
}
