import { emptyLiveConsumptionSnapshot } from '@exawatt/core';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONSUMPTION_CHROME } from '@/components/consumption/flux';
import { resetLiveConsumptionForTests } from '@/components/consumption/live-store';
import { UsageClient } from './usage-client';
import { AnalyticsClient } from './analytics/analytics-client';
import {
  installBridgeDouble,
  removeBridgeDouble,
} from '@/test-support/desktop-bridge-double';

afterEach(() => {
  document.documentElement.style.removeProperty('--exa-foundation-canvas');
  resetLiveConsumptionForTests();
  removeBridgeDouble();
  vi.useRealTimers();
});

describe('Usage theme percolation', () => {
  it('keeps one mounted surface on generated root variables', () => {
    const view = render(<UsageClient />);
    const surface = view.container.querySelector<HTMLElement>(
      '[data-consumption-surface]'
    );
    expect(surface).not.toBeNull();
    expect(surface?.style.background).toBe(CONSUMPTION_CHROME.canvas);
    const card = view.container.querySelector<HTMLElement>(
      '[data-usage-account]'
    );
    expect(card?.style.borderColor).toBe(CONSUMPTION_CHROME.border);

    document.documentElement.style.setProperty(
      '--exa-foundation-canvas',
      '#f3f5f2'
    );
    expect(view.container.querySelector('[data-consumption-surface]')).toBe(
      surface
    );
    expect(surface?.style.background).toBe('var(--exa-foundation-canvas)');
  });
});

describe('Usage tabs', () => {
  it('opens on Overview with the account cards and links to Analytics', () => {
    const view = render(<UsageClient />);
    const overview = screen.getByRole('link', { name: 'Overview' });
    expect(overview.getAttribute('aria-current')).toBe('page');
    expect(
      screen.getByRole('link', { name: 'Analytics' }).getAttribute('href')
    ).toBe('/usage/analytics');
    expect(
      view.container.querySelectorAll('[data-usage-account]').length
    ).toBeGreaterThan(0);
  });

  it('keeps the breakdown and its raw-units lens on Analytics', () => {
    const view = render(<AnalyticsClient />);
    expect(
      screen
        .getByRole('link', { name: 'Analytics' })
        .getAttribute('aria-current')
    ).toBe('page');
    expect(view.container.querySelector('[data-usage-account]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'By agent' }));
    fireEvent.click(screen.getByRole('button', { name: 'raw tokens' }));
    expect(view.container.innerHTML).toContain('--exa-consumption-units-');
  });
});

/* ------------------------------------------------------------------ */
/* BUG-016 — three states, not two                                     */
/* ------------------------------------------------------------------ */

/**
 * The page used to have two presentations for three situations. Without a
 * desktop bridge it showed the demo week under a Demo banner, which is honest
 * on the hosted web app. With a bridge whose command engine had died it showed
 * a COMPLETE LIVE READ OF ZERO, with no banner at all — a stronger claim than
 * the demo corpus it was reported as, because it says this machine burned
 * nothing. A field report of "usage shows demo data" could not be told apart
 * from a stale build, a crashed scanner, or a deliberate Demo tenant.
 */
function installBridge(options: {
  phase?: 'starting' | 'ready' | 'paused';
  snapshotRejects?: boolean;
  spendable?: boolean;
  useReset?: () => Promise<'reset'>;
}) {
  let changed = () => {};
  const { phase } = options;
  installBridgeDouble({
    consumption: {
      useReset: options.useReset,
      snapshot: async () => {
        if (options.snapshotRejects) {
          throw new Error("No handler registered for 'consumption:snapshot'");
        }
        const snapshot = emptyLiveConsumptionSnapshot(Date.now());
        if (options.spendable)
          snapshot.providerPlanAccounts = [
            {
              source: 'codex',
              status: 'ok',
              observedAt: new Date().toISOString(),
              planType: 'pro',
              spend: null,
              canUseReset: true,
              resets: { available: 2, credits: null },
            },
          ];
        return snapshot;
      },
      rescan: async () => {},
      cancelScan: async () => {},
      onUpdated: () => () => {},
    },
    ...(phase
      ? {
          commandEngine: {
            phase: async () => phase,
            onChanged: () => () => {},
          },
        }
      : {}),
    pty: { list: async () => [], closedSessions: async () => [] },
    workspace: {
      load: async () => ({ projects: [] }),
      onChanged: cb => {
        changed = () => cb({});
        return () => {};
      },
    },
  });
  return () => changed();
}

describe('Usage tells the three read states apart', () => {
  it('shows the demo corpus, bannered, where there is no desktop bridge', () => {
    render(<UsageClient />);
    expect(screen.getByText('Demo data')).toBeTruthy();
    expect(screen.queryByText('Command engine paused')).toBeNull();
  });

  it('names a paused command engine instead of reading zero', async () => {
    installBridge({ phase: 'paused', snapshotRejects: true });
    const view = render(<UsageClient />);
    await waitFor(() =>
      expect(screen.getByText('Command engine paused')).toBeTruthy()
    );
    // not a demo: the demo corpus is the honest answer only with no bridge
    expect(screen.queryByText('Demo data')).toBeNull();
    expect(
      view.container.querySelector('[data-consumption-engine="paused"]')
    ).not.toBeNull();
    expect(
      screen.getByText(/nothing on this page was read from this machine/i)
    ).toBeTruthy();
  });

  it('marks a first failed read and a stale refresh differently, clearing both after recovery', async () => {
    vi.useFakeTimers();
    const options = { snapshotRejects: true };
    const changed = installBridge(options);
    const view = render(<UsageClient />);
    const notice = () =>
      view.container
        .querySelector('[data-consumption-read]')
        ?.getAttribute('data-consumption-read');
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(notice()).toBe('retrying');
    expect(view.container.querySelector('[data-usage-empty]')).toBeNull();
    options.snapshotRejects = false;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(notice()).toBeUndefined();
    options.snapshotRejects = true;
    changed();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(notice()).toBe('stale');
    options.snapshotRejects = false;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(notice()).toBeUndefined();
  });

  it('withholds burn and spending from stale accounts without losing a pending receipt', async () => {
    vi.useFakeTimers();
    let answer!: (result: 'reset') => void;
    const useReset = vi.fn(
      () =>
        new Promise<'reset'>(resolve => {
          answer = resolve;
        })
    );
    const options = { snapshotRejects: false, spendable: true, useReset };
    const changed = installBridge(options);
    const view = render(<UsageClient />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const spend = view.container.querySelector<HTMLButtonElement>(
      '[data-usage-use-reset]'
    )!;
    expect(spend.disabled).toBe(false);
    fireEvent.click(spend);
    fireEvent.click(
      document.querySelector('[data-slot="dialog-primary-action"]')!
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    options.snapshotRejects = true;
    changed();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(
      view.container.querySelector('[data-usage-burn="unread"]')
    ).not.toBeNull();
    expect(
      view.container.querySelector('[data-usage-reset-pending]')
    ).not.toBeNull();
    await act(async () => answer('reset'));
    expect(
      view.container.querySelector('[data-usage-reset-outcome="reset"]')
    ).not.toBeNull();
    expect(spend.disabled).toBe(true);
    fireEvent.click(spend);
    expect(useReset).toHaveBeenCalledOnce();
    options.snapshotRejects = false;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(spend.disabled).toBe(false);
    expect(
      view.container.querySelector('[data-usage-burn-total]')
    ).not.toBeNull();
  });

  it('shows neither banner once the local read answers', async () => {
    installBridge({ phase: 'ready' });
    const view = render(<UsageClient />);
    await waitFor(() => expect(screen.queryByText('Demo data')).toBeNull());
    expect(screen.queryByText('Command engine paused')).toBeNull();
    expect(
      view.container.querySelector('[data-consumption-engine="paused"]')
    ).toBeNull();
  });
});
