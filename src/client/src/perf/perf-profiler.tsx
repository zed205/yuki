// TEMPORARY — instrumentation for streaming perf diagnosis. DELETE AFTER MEASUREMENT.
'use client';

import { Profiler, useLayoutEffect, useState } from 'react';

type PerfSample = {
  id: string;
  phase: string;
  selfMs: number;
  totalMs: number;
  t: number; // performance.now() at commit
};

type PerfState = {
  samples: PerfSample[];
  byId: Record<string, { renders: number; totalSelfMs: number; maxSelfMs: number }>;
};

// SSR-safe global store
function getStore(): PerfState {
  if (typeof window === 'undefined') return { samples: [], byId: {} };
  if (!window.__perf) window.__perf = { samples: [], byId: {} };
  return window.__perf;
}

declare global {
  interface Window {
    __perf?: PerfState;
  }
}

// Hydration-safe: on the server and during hydration render children only,
// then enable the real Profiler on the client afterwards.
export function PerfProfiler({
  id,
  children,
}: {
  id: string;
  children: React.ReactNode;
}) {
  const [enabled, setEnabled] = useState(false);
  useLayoutEffect(() => setEnabled(true), []);

  if (!enabled) return <>{children}</>;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- React 19 ProfilerOnRenderCallback signature
  const onRender = (...args: any[]) => {
    const [id, phase, actualDuration] = args;
    const commitTime = args[5] ?? 0;
    const store = getStore();
    const t = typeof performance !== 'undefined' ? performance.now() : 0;
    store.samples.push({ id, phase, selfMs: actualDuration, totalMs: commitTime - (args[4] ?? 0), t });
    const entry = (store.byId[id] ??= { renders: 0, totalSelfMs: 0, maxSelfMs: 0 });
    entry.renders += 1;
    entry.totalSelfMs += actualDuration;
    entry.maxSelfMs = Math.max(entry.maxSelfMs, actualDuration);
    // Cap samples to avoid unbounded growth
    if (store.samples.length > 5000) store.samples.splice(0, store.samples.length - 5000);
  };

  return (
    <Profiler id={id} onRender={onRender}>
      {children}
    </Profiler>
  );
}
