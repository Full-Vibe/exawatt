import type { HostPowerSnapshot } from '@exawatt/core/desktop-bridge';
import type { DiagnosticRecorder } from './diagnostics-log';

type HostPowerEvent =
  | 'on-ac'
  | 'on-battery'
  | 'lock-screen'
  | 'unlock-screen'
  | 'suspend'
  | 'resume';

interface HostPowerSource {
  isOnBatteryPower(): boolean;
  getScreenLockState(): HostPowerSnapshot['screenLock'];
  on(event: HostPowerEvent, listener: () => void): unknown;
  removeListener(event: HostPowerEvent, listener: () => void): unknown;
}

export interface HostPowerObserver {
  getSnapshot(): HostPowerSnapshot;
  subscribe(listener: (snapshot: HostPowerSnapshot) => void): () => void;
  dispose(): void;
}

/**
 * How long after `suspend` the process may still be running on its way into
 * sleep. macOS gives a process at most 30 s between announcing sleep and
 * sleeping, so the process running later than this is the host awake again.
 */
export const SLEEP_ENTRY_GRACE_MS = 60_000;

/** What showed the host was awake again when no `resume` had said so. */
type WakeEvidence = 'deadline' | 'read' | 'power-event' | 'lock-event';

interface HostPowerOptions {
  now?: () => number;
  /** Runs `fn` once after `ms`; returns its cancel. Default: an unref'd timer. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  record?: DiagnosticRecorder;
}

function unrefTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/**
 * Called after Electron is ready. Observes only: no assertions, signals, or
 * Session references. Listeners belong to this observer and dispose together.
 *
 * `suspended` is a hold on board rendering, plan reads and the awake clock,
 * so it has more than one way out (BUG-364). `resume` ends it, and so does an
 * unlock. Past `SLEEP_ENTRY_GRACE_MS` so does anything that shows this
 * process running: a power or lock event, a read of the snapshot, or the
 * deadline armed at `suspend`. One `resume` that never arrives can no longer
 * leave the app parked until it is relaunched.
 */
export function observeHostPower(
  source: HostPowerSource,
  changed: (snapshot: HostPowerSnapshot) => void,
  options: HostPowerOptions = {}
): HostPowerObserver {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? unrefTimer;
  const readPower = (): HostPowerSnapshot['powerSource'] => {
    try {
      return source.isOnBatteryPower() ? 'battery' : 'ac';
    } catch {
      return 'unknown';
    }
  };
  const readLock = (): HostPowerSnapshot['screenLock'] => {
    try {
      return source.getScreenLockState();
    } catch {
      return 'unknown';
    }
  };
  let snapshot: HostPowerSnapshot = {
    revision: 0,
    powerSource: 'unknown',
    screenLock: 'unknown',
    systemSleep: 'awake',
  };
  let disposed = false;
  let initializing = true;
  /** Wall time of the `suspend` that began the current sleep. */
  let suspendedAt = 0;
  let cancelWakeDeadline: (() => void) | null = null;
  let powerObservation = 0;
  let lockObservation = 0;
  const subscribers = new Set<(snapshot: HostPowerSnapshot) => void>();
  const update = (patch: Partial<Omit<HostPowerSnapshot, 'revision'>>) => {
    if (disposed) return;
    if ('powerSource' in patch) powerObservation += 1;
    if ('screenLock' in patch) lockObservation += 1;
    const next = { ...snapshot, ...patch };
    if (
      next.powerSource === snapshot.powerSource &&
      next.screenLock === snapshot.screenLock &&
      next.systemSleep === snapshot.systemSleep
    )
      return;
    snapshot = {
      ...next,
      revision: snapshot.revision + (initializing ? 0 : 1),
    };
    if (initializing) return;
    changed({ ...snapshot });
    for (const listener of subscribers) listener({ ...snapshot });
  };
  // A newer event wins if a source delivers it during the snapshot read.
  const refresh = (awake = false) => {
    const powerBefore = powerObservation;
    const lockBefore = lockObservation;
    const powerSource = readPower();
    const screenLock = readLock();
    update({
      ...(awake ? { systemSleep: 'awake' as const } : {}),
      ...(powerBefore === powerObservation ? { powerSource } : {}),
      ...(lockBefore === lockObservation ? { screenLock } : {}),
    });
  };
  const endSleep = () => {
    cancelWakeDeadline?.();
    cancelWakeDeadline = null;
  };
  /** True when this process is running later than a sleep entry allows. */
  const overdue = () =>
    snapshot.systemSleep === 'suspended' &&
    now() - suspendedAt >= SLEEP_ENTRY_GRACE_MS;
  /** The host is awake and no `resume` said so. Says how it was noticed. */
  const noteMissedResume = (evidence: WakeEvidence) => {
    endSleep();
    options.record?.('host-power.resume-missed', {
      evidence,
      suspendedForMs: Math.max(0, now() - suspendedAt),
    });
  };
  const wakeIfOverdue = (evidence: WakeEvidence): boolean => {
    if (disposed || !overdue()) return false;
    noteMissedResume(evidence);
    // Power and lock can both have changed during the sleep: re-read them.
    refresh(true);
    return true;
  };
  // A power event is the one other moment the host is known to be awake, so
  // an UNKNOWN lock gets one more read there (BUG-300: `on-ac` alone left a
  // board's ambient motion parked). A known lock only changes by its events,
  // except across a sleep nothing reported the end of.
  const power = (powerSource: HostPowerSnapshot['powerSource']) => {
    const woke = overdue();
    if (woke) noteMissedResume('power-event');
    const awake = woke ? { systemSleep: 'awake' as const } : {};
    if (snapshot.screenLock !== 'unknown' && !woke) {
      update({ powerSource });
      return;
    }
    const lockBefore = lockObservation;
    const screenLock = readLock();
    update({
      powerSource,
      ...awake,
      ...(lockBefore === lockObservation ? { screenLock } : {}),
    });
  };
  const listeners: Record<HostPowerEvent, () => void> = {
    'on-ac': () => power('ac'),
    'on-battery': () => power('battery'),
    'lock-screen': () => {
      const woke = overdue();
      if (woke) noteMissedResume('lock-event');
      update({
        screenLock: 'locked',
        ...(woke ? { systemSleep: 'awake' as const } : {}),
      });
    },
    // A person unlocked this machine, so it is awake whatever came before.
    'unlock-screen': () => {
      if (snapshot.systemSleep === 'suspended') noteMissedResume('lock-event');
      update({ screenLock: 'unlocked', systemSleep: 'awake' });
    },
    suspend: () => {
      if (disposed) return;
      endSleep();
      suspendedAt = now();
      update({ systemSleep: 'suspended' });
      // The hold's own deadline. A timer cannot fire while the host sleeps,
      // so when this one runs the process is running, and the check decides.
      const arm = () => {
        cancelWakeDeadline = setTimer(() => {
          cancelWakeDeadline = null;
          if (disposed || snapshot.systemSleep !== 'suspended') return;
          if (!wakeIfOverdue('deadline')) arm();
        }, SLEEP_ENTRY_GRACE_MS);
      };
      arm();
    },
    // Power/lock can change while the process is suspended. Re-read both;
    // never convert wake into an invented unlock event.
    resume: () => {
      endSleep();
      refresh(true);
    },
  };
  for (const event of Object.keys(listeners) as HostPowerEvent[]) {
    source.on(event, listeners[event]);
  }
  // Subscribe first: a lock between monitor construction and this sample
  // must not be lost. Reads happen only here, when a sleep ends and (for an
  // unknown lock) on a power event; never on a polling timer.
  refresh();
  initializing = false;
  return {
    // Being asked is itself evidence the process is running.
    getSnapshot: () => {
      wakeIfOverdue('read');
      return { ...snapshot };
    },
    subscribe: listener => {
      if (!disposed) subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      endSleep();
      subscribers.clear();
      for (const event of Object.keys(listeners) as HostPowerEvent[]) {
        source.removeListener(event, listeners[event]);
      }
    },
  };
}
