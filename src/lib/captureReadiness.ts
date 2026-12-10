// Hidden WebView2 pages can freeze fetch callbacks; keep only the form's capture page ready.
export function keepCaptureWindowReady(locks: LockManager | undefined, ownerId: string) {
  if (!locks) return { ready: Promise.resolve(), release: () => {} };

  const controller = new AbortController();
  let releaseLock!: () => void;
  const held = new Promise<void>((resolve) => { releaseLock = resolve; });
  let acquired!: () => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { acquired = resolve; failed = reject; });

  void locks.request(`fallvault-capture-${ownerId}`, { signal: controller.signal }, () => {
    acquired();
    return held;
  }).catch((error) => {
    if (controller.signal.aborted) acquired();
    else failed(error);
  });

  return {
    ready,
    release() {
      controller.abort();
      releaseLock();
    },
  };
}
