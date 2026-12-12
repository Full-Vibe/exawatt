/**
 * ENG-038 — composes the local scanner with every provider plan-account read
 * behind the ONE `ConsumptionScannerLike` seam the IPC layer serves.
 *
 * The two source classes stay structurally separate — the scanner never
 * gains network code, an account read never reads a local corpus — and this
 * is the only place their outputs meet:
 *
 * - `planWindows`, `windowObservations`, and `providerPlanAccounts` merge
 *   additively, and `windowRates` is derived once from the merged history. An account read MAY report a
 *   bucket the local scanner also reports (Codex writes its windows into
 *   rollout logs too): both stay on the snapshot and the renderer keeps the
 *   fresher per bucket (`latestPlanWindows`), which is exactly what a banked
 *   reset needs, since the logs only catch up on the next Codex turn.
 * - The served `scanState.revision` is the scanner revision plus every
 *   account's revision. All are monotonic within a launch, so the sum is
 *   too, and the renderer's revision-gated pulls keep working unchanged.
 * - A snapshot pull or rescan nudges each account's `maybeRefresh()`, fire
 *   and forget and cadence-throttled in the service, so pulls never block on
 *   a read. An account whose harness left no local files at all is not read:
 *   a machine without Codex never starts a Codex app-server. An account with
 *   no local ledger (Google, ENG-038 slice 4) states its harness's presence
 *   itself (`installed()`); absent, it is neither read nor carried on the
 *   snapshot, so the renderer sees no account at all rather than a failure.
 */
import type {
  ConsumptionScanState,
  ConsumptionSourceId,
  ConsumptionUpdatedEvent,
  LiveConsumptionSnapshot,
  LiveConsumptionSnapshotRequest,
} from '@exawatt/core';
import { derivePlanWindowRates, idleScanState } from '@exawatt/core';
import type { ConsumptionScannerLike } from '../consumption-ipc';
import type { PlanAccountSource, PlanAccountView } from './plan-account-service';

export class ProviderPlanCompositeSource implements ConsumptionScannerLike {
  /** Last RAW scanner scan state (its own revision, never the composed one). */
  private lastScanState: ConsumptionScanState | null = null;
  /** Sources whose corpus held zero files at the last snapshot. */
  private emptySources: readonly ConsumptionSourceId[] = [];

  constructor(
    private readonly scanner: ConsumptionScannerLike,
    private readonly accounts: readonly PlanAccountSource[]
  ) {}

  /** Use a single presence verdict to both gate a read and decide what the
   *  renderer sees. Ledgered accounts are always carried, even if the corpus
   *  is empty. Reads wait for the first complete scan. */
  private nudge(account: PlanAccountSource): boolean | 'unreadable' {
    const installed = account.installed?.() ?? true;
    if (
      installed === true &&
      this.lastScanState?.firstScanComplete &&
      !(this.emptySources as readonly string[]).includes(account.source)
    ) {
      void account.maybeRefresh();
    }
    return installed;
  }

  /** Accounts carried on the snapshot: every ledgered one (the renderer
   *  judges its state), and a ledgerless one only where its harness is. */
  private carried(): PlanAccountView[] {
    return this.accounts.flatMap(source => {
      const installed = this.nudge(source);
      if (installed === false) return [];
      const view = source.view();
      if (installed === 'unreadable' && view.account.status !== 'disabled') {
        // A previous observation remains useful at its true age.
        return [
          {
            ...view,
            account: {
              ...view.account,
              status: 'unavailable' as const,
              failure: 'presence-unreadable' as const,
            },
          },
        ];
      }
      return [view];
    });
  }

  private accountRevision(): number {
    return this.accounts.reduce((n, account) => n + account.revision, 0);
  }

  async snapshot(
    request?: LiveConsumptionSnapshotRequest
  ): Promise<LiveConsumptionSnapshot> {
    const snapshot = await this.scanner.snapshot(request);
    this.lastScanState = snapshot.scanState;
    this.emptySources = snapshot.emptySources;
    const views = this.carried();
    // Every account's revision, carried or not, so the sum stays monotonic
    // when a harness appears mid-launch.
    const revision = snapshot.scanState.revision + this.accountRevision();
    const windowObservations = [
      ...snapshot.windowObservations,
      ...views.flatMap(v => v.observations),
    ].sort((left, right) => left.observedAtMs - right.observedAtMs);
    return {
      ...snapshot,
      scanState: { ...snapshot.scanState, revision },
      planWindows: [...snapshot.planWindows, ...views.flatMap(v => v.windows)],
      windowObservations,
      // One pace per bucket from the merged history: a bucket both the logs
      // and the account report is one series, not two competing rates.
      windowRates: derivePlanWindowRates(windowObservations),
      providerPlanAccounts: views.map(v => v.account),
    };
  }

  rescan(): void {
    for (const account of this.accounts) this.nudge(account);
    this.scanner.rescan();
  }

  cancelScan(): void {
    this.scanner.cancelScan();
  }

  onUpdated(listener: (event: ConsumptionUpdatedEvent) => void): () => void {
    const compose = (scanState: ConsumptionScanState): ConsumptionUpdatedEvent => {
      const revision = scanState.revision + this.accountRevision();
      return { revision, scanState: { ...scanState, revision } };
    };
    const offScanner = this.scanner.onUpdated(event => {
      this.lastScanState = event.scanState;
      listener(compose(event.scanState));
    });
    const offAccounts = this.accounts.map(account =>
      account.onUpdated(() => {
        listener(compose(this.lastScanState ?? idleScanState()));
      })
    );
    return () => {
      offScanner();
      for (const off of offAccounts) off();
    };
  }
}
