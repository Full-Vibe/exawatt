/**
 * Squirrel.Mac staging for Restart to Update (BUG-286).
 *
 * With `autoInstallOnAppQuit` false (decision `0009`), electron-updater's
 * `MacUpdater` reports an update as downloaded before Squirrel.Mac has seen
 * it: Squirrel fetches the zip from MacUpdater's local proxy only when
 * `quitAndInstall()` runs. Every Squirrel refusal (a bundle identifier or code
 * signature the running app cannot accept, incident `0026`) therefore arrived
 * after the shutdown had already stopped every agent.
 *
 * Staging asks Squirrel to take the update while nothing has stopped yet.
 * MacUpdater's own `update-downloaded` listener on the same native updater
 * marks it staged, so the later `quitAndInstall()` goes straight to the
 * native install. A refusal here costs the operator nothing but the notice.
 *
 * Neither function bounds its own wait. The lifecycle owner
 * (`shutdown-coordinator.ts`) owns every deadline in the restart, names the
 * wait on screen, and lets the operator cancel staging; its `AbortSignal`
 * ends a caller's wait here.
 *
 * One Squirrel check is one operation (the 0.1.22 review: each abandoned
 * restart used to leave its own listener pair behind, so a late answer
 * flipped `staged` under a notice that said the update had failed). The
 * check holds one listener pair from `checkForUpdates()` until Squirrel
 * answers or the call throws, and removes it on each. A caller that stops
 * waiting leaves the check running, because Squirrel cannot be called off
 * (a second `checkForUpdates()` while one runs is answered with an error);
 * a retry joins it rather than asking twice. Squirrel's answer, however
 * late, is reported to `events` marked `late` when no caller was still
 * waiting, so the updater can make its status say so.
 *
 * A check belongs to the version it was started for (BUG-365). When a newer
 * download arrives while Squirrel is still answering for the last one, that
 * answer is `superseded`: it marks nothing staged. Callers for the old
 * version are released when it changes. Only a fresh caller can request
 * staging for the replacement, once the old check answers. The check
 * in flight itself has no deadline here, deliberately: nothing can end it
 * but Squirrel, every caller's wait is bounded by the lifecycle owner, and
 * the wait is named on screen and recorded when it runs out.
 */

export const UPDATE_REPLACED =
  'The download changed. Check the version and restart again.';

/** The surface of Electron's native `autoUpdater` this module uses. */
export interface NativeUpdater {
  checkForUpdates(): void;
  on(event: 'update-downloaded', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'update-downloaded', listener: () => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
}

function reasonOf(error: unknown): string {
  return (
    (error instanceof Error ? error.message : String(error)) ||
    'No reason was reported.'
  );
}

/**
 * A wait the caller may abandon: `start` begins it and returns its cleanup,
 * which runs exactly once, whether the wait settles (even synchronously,
 * inside `start`) or `signal` aborts first, in which case it rejects with
 * the signal's reason.
 */
function abandonable<T>(
  signal: AbortSignal | undefined,
  start: (settle: (value: T) => void) => () => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let ended = false;
    let cleanup: (() => void) | null = null;
    const end = () => {
      ended = true;
      signal?.removeEventListener('abort', abandoned);
      cleanup?.();
    };
    const abandoned = () => {
      if (ended) return;
      end();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abandoned, { once: true });
    const release = start(value => {
      if (ended) return;
      end();
      resolve(value);
    });
    if (ended) release();
    else cleanup = release;
  });
}

interface NativeStagingEvents {
  /** Squirrel took `version`. `late` when no caller was still waiting. */
  accepted(answer: { version: string; late: boolean }): void;
  refused(reason: string, answer: { version: string; late: boolean }): void;
  /** Squirrel answered for `version` after `by` replaced it. `reason` is
   *  its refusal, or null when it accepted the replaced download. */
  superseded(answer: {
    version: string;
    by: string;
    reason: string | null;
  }): void;
}

export interface NativeStaging {
  /**
   * Asks Squirrel.Mac to fetch, unzip and verify the downloaded update.
   * Resolves null once it has (at once when it already has), or with
   * Squirrel's reason for refusing; rejects with `signal`'s reason if the
   * caller stops waiting first, and when nothing has been downloaded.
   */
  stage(signal?: AbortSignal): Promise<string | null>;
  /** The version Squirrel has accepted, when it is the downloaded one. */
  readonly stagedVersion: string | null;
  /** True while Squirrel is answering a check. */
  readonly busy: boolean;
  /** A new download is one Squirrel has not seen, whatever its version. */
  downloaded(version: string): void;
}

type StagingCaller = (reason: string | null) => void;

export function createNativeStaging(
  native: NativeUpdater,
  events: NativeStagingEvents
): NativeStaging {
  /** The version of the latest download; null before the first. */
  let target: string | null = null;
  let stagedVersion: string | null = null;
  /** The check Squirrel is answering, and who waits on it; null when none. */
  let inFlight: { version: string; callers: Set<StagingCaller> } | null = null;

  const begin = (version: string, callers: Set<StagingCaller>) => {
    inFlight = { version, callers };
    native.on('update-downloaded', onDownloaded);
    native.on('error', onError);
    try {
      native.checkForUpdates();
    } catch (error) {
      answer(reasonOf(error));
    }
  };
  const answer = (reason: string | null) => {
    const check = inFlight;
    if (!check) return;
    inFlight = null;
    native.removeListener('update-downloaded', onDownloaded);
    native.removeListener('error', onError);
    if (target !== null && check.version !== target) {
      events.superseded({ version: check.version, by: target, reason });
      if (check.callers.size > 0) begin(target, check.callers);
      return;
    }
    const late = check.callers.size === 0;
    if (reason === null) {
      stagedVersion = check.version;
      events.accepted({ version: check.version, late });
    } else {
      events.refused(reason, { version: check.version, late });
    }
    for (const caller of [...check.callers]) caller(reason);
  };
  const onDownloaded = () => answer(null);
  const onError = (error: Error) => answer(reasonOf(error));

  return {
    stage(signal) {
      const version = target;
      if (version === null) {
        return Promise.reject(new Error('No downloaded update is ready'));
      }
      if (stagedVersion === version) return Promise.resolve(null);
      return abandonable<string | null>(signal, settle => {
        if (inFlight) {
          const callers = inFlight.callers;
          callers.add(settle);
          return () => callers.delete(settle);
        }
        const callers = new Set<StagingCaller>([settle]);
        begin(version, callers);
        return () => callers.delete(settle);
      });
    },
    get stagedVersion() {
      return stagedVersion !== null && stagedVersion === target
        ? stagedVersion
        : null;
    },
    get busy() {
      return inFlight !== null;
    },
    downloaded(version) {
      if (inFlight && target !== version) {
        for (const caller of [...inFlight.callers]) {
          caller(UPDATE_REPLACED);
        }
      }
      target = version;
      stagedVersion = null;
    },
  };
}

/**
 * Starts the install and resolves only if it fails, with the reason. A
 * successful install ends the process, so the promise is simply never
 * settled; the lifecycle owner's deadline covers an installer that neither
 * fails nor ends the app, and its `signal` removes the listener.
 */
export function watchNativeInstall(
  native: NativeUpdater,
  install: () => void,
  signal?: AbortSignal
): Promise<string> {
  return abandonable<string>(signal, settle => {
    const onError = (error: Error) => settle(reasonOf(error));
    native.on('error', onError);
    try {
      install();
    } catch (error) {
      settle(reasonOf(error));
    }
    return () => native.removeListener('error', onError);
  });
}
