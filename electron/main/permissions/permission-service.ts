import {
  PERMISSIONS,
  ensureOutcome,
  stateFromRead,
  type PermissionDeclaration,
  type PermissionEnsureRequest,
  type PermissionEnsureResult,
  type PermissionId,
  type PermissionPrimerRequest,
  type PermissionRead,
  type PermissionState,
  type PermissionsSnapshot,
} from '@exawatt/core';
import type { DiagnosticRecorder } from '../diagnostics-log';

/**
 * Main's owner of every grant in the registry (`@exawatt/core`'s
 * `PERMISSIONS`, ENG-045): it reads each status without prompting, raises a
 * system prompt only for a user who pressed Continue on the first-party
 * primer, and tells the renderer what changed. The renderer gets a read-only
 * snapshot and one door, `ensure`. The service declares and asks; it enforces
 * nothing, because macOS (or, later, the Exawatt system a grant names) is
 * what enforces a grant.
 *
 * Two rules keep it honest over a long run (BUG-364). A read is one bounded
 * call per grant at a time, and a read that fails or times out changes
 * nothing: the last status macOS gave stands, marked `stale`, so a user who
 * allowed notifications does not lose them to one bad read. And the wait on
 * a raised system prompt has a deadline, so a prompt that never settles
 * stops holding the status and the Allow button.
 */

/** What a grant needs from the platform, one set per registry entry. */
export interface PermissionProvider {
  /** Reads the status without prompting. A read that failed says so with
   *  `{ ok: false }`; it never invents `denied`. */
  read(): Promise<PermissionRead>;
  /** Raises the system prompt and resolves once the user has answered it.
   *  Called only after the user pressed Continue on the primer. */
  request(): Promise<void>;
  /** Opens the pane where the user changes the grant by hand. */
  openSettings(): Promise<void>;
}

/** Every declared grant has a provider, and nothing else does. */
type PermissionProviders = {
  readonly [K in PermissionId]: PermissionProvider;
};

interface PermissionServiceDependencies {
  providers: PermissionProviders;
  /** The declarations to serve; the registry unless a test supplies its own. */
  declarations?: readonly PermissionDeclaration[];
  now?: () => number;
  /** Tells every renderer the snapshot changed. */
  publish: (snapshot: PermissionsSnapshot) => void;
  /** Asks a renderer to show the primer; true when a window took it. */
  offerPrimer: (request: PermissionPrimerRequest) => boolean;
  /** Where a read or a prompt that did not answer is recorded. */
  record?: DiagnosticRecorder;
  /** Runs `fn` once after `ms`; returns its cancel. Default: an unref'd timer. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

/** How long one status read may take. The native read answers in
 *  milliseconds; past this it is treated as a read that failed. */
export const PERMISSION_READ_TIMEOUT_MS = 5_000;

/** How long a raised system prompt is waited on. A prompt nobody answers,
 *  or a native call that never settles, stops holding the grant's status and
 *  the Allow button after this long. The user's answer is still read when it
 *  comes. */
export const PERMISSION_PROMPT_TIMEOUT_MS = 120_000;

function unrefTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Why a read produced no status. */
type ReadFailure = 'timeout' | 'threw' | 'unavailable';

/** What one provider read came to. */
type ReadOutcome =
  | { ok: true; state: PermissionState }
  | { ok: false; failure: ReadFailure };

export interface PermissionService {
  snapshot(): PermissionsSnapshot;
  /** Re-reads every grant now. Never prompts. */
  refresh(): Promise<PermissionsSnapshot>;
  /** The renderer's door: what to do next to get this grant. */
  ensure(
    id: PermissionId,
    request: PermissionEnsureRequest
  ): Promise<PermissionEnsureResult>;
  /**
   * The door for main's own code, at the moment of need: may it proceed to do
   * the thing that needs this grant right now? When the answer is no because
   * the user was never asked, the primer is offered (once per launch) and the
   * caller drops the work; the system prompt is never raised from here.
   */
  require(id: PermissionId, reason: string): Promise<boolean>;
  openSettings(id: PermissionId): Promise<void>;
}

export function createPermissionService(
  dependencies: PermissionServiceDependencies
): PermissionService {
  const declarations = dependencies.declarations ?? PERMISSIONS;
  const now = dependencies.now ?? Date.now;
  const setTimer = dependencies.setTimer ?? unrefTimer;
  const record: DiagnosticRecorder = dependencies.record ?? (() => {});
  const known = new Map<
    PermissionId,
    { state: PermissionState; checkedAt: number | null; stale: boolean }
  >(
    declarations.map(declaration => [
      declaration.id,
      { state: 'unknown', checkedAt: null, stale: false },
    ])
  );
  /** The read each grant has in flight; every caller in that time shares it. */
  const reading = new Map<PermissionId, Promise<PermissionState>>();
  /** Provider reads that outlived their deadline and have not settled yet.
   *  No second native call is stacked on one that is still out. */
  const overdueReads = new Set<PermissionId>();
  /** Grants whose latest read failed, so a run of failures records once. */
  const failing = new Map<PermissionId, ReadFailure>();
  /** Requests whose system prompt is being waited on, by the wait's identity. */
  const asking = new Map<PermissionId, object>();
  /** Grants the user was asked for in this launch. */
  const requested = new Set<PermissionId>();
  const primerOffered = new Set<PermissionId>();

  const declarationOf = (id: PermissionId) => {
    const declaration = declarations.find(candidate => candidate.id === id);
    if (!declaration) throw new Error(`Undeclared permission: ${id}`);
    return declaration;
  };

  function snapshot(): PermissionsSnapshot {
    return declarations.map(declaration => {
      const entry = known.get(declaration.id)!;
      return {
        id: declaration.id,
        state: entry.state,
        checkedAt: entry.checkedAt,
        ...(entry.stale ? { stale: true as const } : {}),
      };
    });
  }

  /** One provider read as an outcome; never a rejection. */
  function providerRead(id: PermissionId): Promise<ReadOutcome> {
    return Promise.resolve()
      .then(() => dependencies.providers[id].read())
      .then(
        (read): ReadOutcome =>
          read.ok
            ? { ok: true, state: read.state }
            : { ok: false, failure: 'unavailable' },
        (): ReadOutcome => ({ ok: false, failure: 'threw' })
      );
  }

  /** Fold one read into what is known and tell the renderer what changed. */
  function settle(id: PermissionId, outcome: ReadOutcome): PermissionState {
    const previous = known.get(id)!;
    if (!outcome.ok) {
      if (failing.get(id) !== outcome.failure) {
        failing.set(id, outcome.failure);
        record('permissions.read-failed', {
          id,
          cause: outcome.failure,
          keeping: previous.state,
        });
      }
      // No status came back, so none replaces the last one that did. A grant
      // never read keeps saying `unknown`, which is what it is.
      const stale = previous.checkedAt !== null;
      if (previous.stale !== stale) {
        known.set(id, { ...previous, stale });
        dependencies.publish(snapshot());
      }
      return previous.state;
    }
    failing.delete(id);
    let state = outcome.state;
    // While the system prompt is up, macOS can already report the grant as
    // denied. That is a prompt nobody has answered yet, not a refusal.
    if (state === 'denied' && asking.has(id)) state = 'not-determined';
    // A grant given in this launch that only takes effect after a restart.
    if (
      state === 'granted' &&
      declarationOf(id).needsRelaunch &&
      requested.has(id)
    ) {
      state = 'needs-relaunch';
    }
    known.set(id, { state, checkedAt: now(), stale: false });
    if (previous.state !== state || previous.stale) {
      dependencies.publish(snapshot());
    }
    return state;
  }

  function readOnce(id: PermissionId): Promise<PermissionState> {
    if (overdueReads.has(id)) {
      // The last native read is still out. Its answer is folded in when it
      // arrives; until then the status is what was last known.
      return Promise.resolve(settle(id, { ok: false, failure: 'timeout' }));
    }
    return new Promise<PermissionState>(resolve => {
      let timedOut = false;
      const cancel = setTimer(() => {
        timedOut = true;
        overdueReads.add(id);
        resolve(settle(id, { ok: false, failure: 'timeout' }));
      }, PERMISSION_READ_TIMEOUT_MS);
      void providerRead(id).then(outcome => {
        cancel();
        if (timedOut) overdueReads.delete(id);
        // A late answer is still an answer about the grant.
        const state = settle(id, outcome);
        if (!timedOut) resolve(state);
      });
    });
  }

  function readState(id: PermissionId): Promise<PermissionState> {
    const inFlight = reading.get(id);
    if (inFlight) return inFlight;
    const read = readOnce(id).finally(() => {
      if (reading.get(id) === read) reading.delete(id);
    });
    reading.set(id, read);
    return read;
  }

  /** A read that begins now, never one that was already under way. */
  async function readFresh(id: PermissionId): Promise<PermissionState> {
    await reading.get(id);
    return readState(id);
  }

  function raisePrompt(id: PermissionId): void {
    requested.add(id);
    if (asking.has(id)) return;
    const wait = {};
    asking.set(id, wait);
    const release = () => {
      if (asking.get(id) === wait) asking.delete(id);
    };
    const cancel = setTimer(() => {
      if (asking.get(id) !== wait) return;
      release();
      record('permissions.prompt-unanswered', {
        id,
        afterMs: PERMISSION_PROMPT_TIMEOUT_MS,
      });
      void readFresh(id).catch(() => undefined);
    }, PERMISSION_PROMPT_TIMEOUT_MS);
    void Promise.resolve()
      .then(() => dependencies.providers[id].request())
      .then(
        () => undefined,
        () => record('permissions.request-failed', { id })
      )
      .then(() => {
        cancel();
        release();
        return readFresh(id);
      })
      .catch(() => undefined);
  }

  return {
    snapshot,

    async refresh() {
      await Promise.all(
        declarations.map(declaration => readState(declaration.id))
      );
      return snapshot();
    },

    async ensure(id, request) {
      const state = await readState(id);
      const next = ensureOutcome(state, request.primed === true);
      if (next !== 'request') return { id, state, outcome: next };
      raisePrompt(id);
      const after = await readState(id);
      const outcome =
        after === 'granted'
          ? 'ready'
          : after === 'needs-relaunch'
            ? 'relaunch'
            : after === 'denied' || after === 'restricted'
              ? 'settings'
              : 'requested';
      return { id, state: after, outcome };
    },

    async require(id, reason) {
      const state = await readState(id);
      if (state === 'granted') return true;
      // A status that cannot be read is not a refusal. Once the user has been
      // asked, the thing is attempted and macOS decides.
      if (state === 'unknown' && requested.has(id)) return true;
      if (
        (state === 'not-determined' || state === 'unknown') &&
        !primerOffered.has(id) &&
        dependencies.offerPrimer({ id, reason })
      ) {
        primerOffered.add(id);
      }
      return false;
    },

    openSettings: id => dependencies.providers[id].openSettings(),
  };
}
