import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busMessage } from '@/lib/bus/bus.test-support';
import { refusedSend } from '@/lib/bus/client';
import { resetSeenThroughForTest, seenThrough } from '@/lib/bus/read-state';
import type { BusDeliveryState, MessageRecord } from '@exawatt/core';
import type { BusMessagesState } from '@/lib/bus/use-bus';
import { EXAWATT_HOSTED_ORIGIN } from '@/lib/analytics/config';
import { ChatterView } from './chatter/chatter-view';
import { TeamDock, resetTeamDockTabForTest, useTeamDockTab } from './team-dock';
import {
  TEAM_DOCK_FOCUS_EVENT,
  requestTeamDockSummon,
} from './team-dock-summon';

const PROJECT = '/work/alpha';
const STATES: BusDeliveryState[] = [
  'delivered',
  'queued',
  'held',
  'terminal',
  'undeliverable',
  'expired',
  'unknown',
];

function message(
  id: string,
  from: string,
  to: string | readonly string[],
  at: number,
  state: BusDeliveryState = 'delivered',
  kind: 'agent' | 'operator' = 'agent'
): MessageRecord {
  return busMessage(id, from, to, at, {
    state,
    reason: `${state} because`,
    operator: kind === 'operator',
    projectId: PROJECT,
  });
}

function renderChatter(
  state: BusMessagesState,
  props: Partial<React.ComponentProps<typeof ChatterView>> = {}
) {
  return render(
    <ChatterView
      projectId={PROJECT}
      projectName="Alpha"
      projectColor="#50e6ff"
      state={state}
      send={async () => refusedSend('Demo cannot send')}
      participants={new Map()}
      visible={false}
      onSelectSession={() => {}}
      {...props}
    />
  );
}

beforeEach(() => {
  window.localStorage.clear();
  resetSeenThroughForTest();
  resetTeamDockTabForTest();
});
afterEach(() => vi.useRealTimers());

describe('Chatter states', () => {
  it('says unavailable in one line and never renders a list', () => {
    const { container } = renderChatter({
      status: 'unavailable',
      reason: 'No bus here.',
    });
    expect(
      container.querySelector('[data-chatter-unavailable]')?.textContent
    ).toBe('No bus here.');
    expect(container.querySelector('[data-chatter-empty]')).toBeNull();
    expect(container.querySelector('[data-chatter-list]')).toBeNull();
  });

  // ENG-031 W28: an empty Project says how agents start talking, and where.
  it('links an empty Project to the review guide, outside the app', () => {
    const { container } = renderChatter({ status: 'ok', messages: [] });
    const guide = container.querySelector<HTMLAnchorElement>(
      '[data-chatter-empty] a[data-chatter-guide]'
    );
    expect(guide).not.toBeNull();
    const url = new URL(guide!.href);
    expect(url.origin).toBe(EXAWATT_HOSTED_ORIGIN);
    expect(url.pathname).toBe('/guides/agents-review-each-other');
    expect(guide!.target).toBe('_blank');
  });

  it('tells an empty Project apart from unavailable and from a failed read', () => {
    const empty = renderChatter({ status: 'ok', messages: [] });
    expect(
      empty.container.querySelector('[data-chatter-empty]')
    ).not.toBeNull();
    expect(
      empty.container.querySelector('[data-chatter-unavailable]')
    ).toBeNull();
    empty.unmount();
    const retry = vi.fn();
    const failed = renderChatter({ status: 'error', message: 'disk', retry });
    fireEvent.click(failed.container.querySelector('[data-chatter-retry]')!);
    expect(retry).toHaveBeenCalledOnce();
    expect(
      failed.container.querySelector('[data-chatter-error]')
    ).not.toBeNull();
    expect(failed.container.querySelector('[data-chatter-empty]')).toBeNull();
  });

  it('renders one row per message, newest first, with its delivery result', () => {
    const messages = STATES.map((state, i) =>
      message(`m${i}`, 'a', 'b', i + 1, state)
    );
    const { container } = renderChatter({ status: 'ok', messages });
    const rows = [...container.querySelectorAll('[data-chatter-row]')];
    expect(rows.map(r => r.getAttribute('data-chatter-row'))).toEqual(
      messages.map(m => m.id).reverse()
    );
    for (const row of rows) {
      const state = row
        .querySelector('[data-chatter-recipient-delivery]')
        ?.getAttribute('data-chatter-recipient-delivery');
      expect(
        row.querySelector(`[data-delivery-glyph="${state}"]`)
      ).not.toBeNull();
      expect(
        row.querySelector('[data-delivery-glyph]')?.getAttribute('aria-label')
      ).toContain(`${state} because`);
    }
  });

  it('names every recipient of a message, each with its own delivery', () => {
    const several = message('m', 'op', ['a', 'b'], 1, 'delivered', 'operator');
    several.deliveries[1].delivery = {
      state: 'queued',
      reason: 'queued because',
      adapter: 'test',
      at: 1,
    };
    const { container } = renderChatter({
      status: 'ok',
      messages: [several],
    });
    const row = container.querySelector('[data-chatter-row="m"]')!;
    expect(
      [...row.querySelectorAll('[data-chatter-recipient-delivery]')].map(node =>
        node.getAttribute('data-chatter-recipient-delivery')
      )
    ).toEqual(['delivered', 'queued']);
    const label = row.getAttribute('aria-label') ?? '';
    expect(label).toContain('a:');
    expect(label).toContain('b:');
    expect(label).toContain('queued because');
  });

  it('keeps the selected row when a new message arrives; only the operator moves it (BUG-333)', () => {
    const older = [message('one', 'a', 'b', 10), message('two', 'b', 'a', 20)];
    const view = (messages: MessageRecord[]) => (
      <ChatterView
        projectId={PROJECT}
        projectName="Alpha"
        projectColor={null}
        state={{ status: 'ok', messages }}
        send={async () => refusedSend('x')}
        participants={new Map()}
        visible={false}
        onSelectSession={() => {}}
      />
    );
    const { container, rerender } = render(view(older));
    const selected = () =>
      container
        .querySelector('[data-chatter-row][data-selected]')
        ?.getAttribute('data-chatter-row');
    const root = container.querySelector('[data-chatter]') as HTMLElement;
    expect(selected()).toBe('two');
    fireEvent.keyDown(root, { key: 'ArrowDown' });
    expect(selected()).toBe('one');
    // chatter keeps arriving above the operator's place
    rerender(view([...older, message('three', 'a', 'b', 30)]));
    expect(selected()).toBe('one');
    rerender(
      view([
        ...older,
        message('three', 'a', 'b', 30),
        message('four', 'b', 'a', 40),
      ])
    );
    expect(selected()).toBe('one');
    // and in the thread too
    fireEvent.keyDown(root, { key: 'Enter' });
    const selectedInThread = () =>
      container
        .querySelector('[data-chatter-thread-message][data-selected]')
        ?.getAttribute('data-chatter-thread-message');
    expect(selectedInThread()).toBe('one');
    rerender(
      view([
        ...older,
        message('three', 'a', 'b', 30),
        message('four', 'b', 'a', 40),
        message('five', 'a', 'b', 50),
      ])
    );
    expect(selectedInThread()).toBe('one');
  });

  it('opens the thread of everyone a message to several Agents involves', () => {
    const messages = [
      message('direct', 'op', ['a', 'b'], 10, 'delivered', 'operator'),
      message('ab', 'a', 'b', 20),
      message('ba', 'b', 'a', 30),
      message('cd', 'c', 'd', 40),
    ];
    const { container } = renderChatter({ status: 'ok', messages });
    fireEvent.click(container.querySelector('[data-chatter-row="direct"]')!);
    expect(
      [...container.querySelectorAll('[data-chatter-thread-message]')].map(m =>
        m.getAttribute('data-chatter-thread-message')
      )
    ).toEqual(['direct', 'ab', 'ba']);
    expect(
      [...container.querySelectorAll('[data-chatter-recipient]')].map(node =>
        node.getAttribute('data-chatter-recipient')
      )
    ).toEqual(['a', 'b']);
  });

  it('marks what arrived since the last look and moves the reading position when shown', () => {
    const messages = [
      message('old', 'a', 'b', 10),
      message('new', 'b', 'a', 20),
      message('mine', 'op', 'a', 30, 'delivered', 'operator'),
    ];
    const hidden = renderChatter({ status: 'ok', messages });
    const unread = () =>
      [
        ...hidden.container.querySelectorAll('[data-chatter-row][data-unread]'),
      ].map(r => r.getAttribute('data-chatter-row'));
    expect(unread()).toEqual(['new', 'old']);
    expect(seenThrough(PROJECT)).toBe(0);
    hidden.rerender(
      <ChatterView
        projectId={PROJECT}
        projectName="Alpha"
        projectColor={null}
        state={{ status: 'ok', messages }}
        send={async () => refusedSend('x')}
        participants={new Map()}
        visible
        onSelectSession={() => {}}
      />
    );
    expect(seenThrough(PROJECT)).toBe(30);
    // still marked until the operator looks away and back
    expect(unread()).toEqual(['new', 'old']);
  });
});

describe('Chatter keyboard and thread', () => {
  it('opens a thread with Enter, backs out with Escape, then hands Escape to the dock', () => {
    const onBack = vi.fn();
    const messages = [
      message('q', 'a', 'b', 10),
      message('r', 'b', 'a', 20),
      message('other', 'c', 'd', 30),
    ];
    const { container } = render(
      <TeamDock
        overlay={false}
        tab="chatter"
        onTabChange={() => {}}
        onBack={onBack}
        panels={[
          {
            id: 'chatter',
            label: 'Chatter',
            content: (
              <ChatterView
                projectId={PROJECT}
                projectName="Alpha"
                projectColor="#50e6ff"
                state={{ status: 'ok', messages }}
                send={async () => refusedSend('Demo cannot send')}
                participants={new Map()}
                visible={false}
                onSelectSession={() => {}}
              />
            ),
          },
        ]}
      />
    );
    const root = container.querySelector('[data-chatter]') as HTMLElement;
    fireEvent.keyDown(root, { key: 'ArrowDown' });
    fireEvent.keyDown(root, { key: 'Enter' });
    expect(root.getAttribute('data-chatter-mode')).toBe('thread');
    expect(
      [...container.querySelectorAll('[data-chatter-thread-message]')].map(m =>
        m.getAttribute('data-chatter-thread-message')
      )
    ).toEqual(['q', 'r']);
    // the opened message and the newest are open in place, with the stamp
    expect(container.querySelectorAll('[data-chatter-stamp]').length).toBe(1);
    fireEvent.keyDown(root, { key: 'Escape' });
    expect(root.getAttribute('data-chatter-mode')).toBe('list');
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(root, { key: 'Escape' });
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('Escape on a dock tab hands focus back, the key the dock says it takes', () => {
    const onBack = vi.fn();
    render(<Dock onBack={onBack} />);
    const tab = screen.getByRole('tab', { selected: true });
    expect(fireEvent.keyDown(tab, { key: 'Escape' })).toBe(false);
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('sends as operator to the chosen Session and shows the result', async () => {
    const send = vi.fn(async (to: string, text: string) => {
      const record = {
        ...message('sent', 'op', to, 40, 'queued', 'operator'),
        text,
      };
      return { ok: true as const, record };
    });
    const messages = [message('q', 'a', 'b', 10)];
    const { container } = renderChatter({ status: 'ok', messages }, { send });
    fireEvent.click(container.querySelector('[data-chatter-row="q"]')!);
    fireEvent.click(container.querySelector('[data-chatter-recipient="b"]')!);
    const field = container.querySelector(
      '[data-chatter-field]'
    ) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'hold on' } });
    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
    });
    expect(send).toHaveBeenCalledWith('b', 'hold on');
    expect(
      container
        .querySelector('[data-chatter-send-result]')
        ?.getAttribute('data-chatter-send-result')
    ).toBe('queued');
  });

  it('shows a refusal as the reason', async () => {
    const { container } = renderChatter({
      status: 'ok',
      messages: [message('q', 'a', 'b', 10)],
    });
    fireEvent.click(container.querySelector('[data-chatter-row="q"]')!);
    const field = container.querySelector(
      '[data-chatter-field]'
    ) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'x' } });
    await act(async () => {
      fireEvent.submit(container.querySelector('[data-chatter-composer]')!);
    });
    const result = container.querySelector('[data-chatter-send-result]');
    expect(result?.getAttribute('data-chatter-send-result')).toBe('refused');
    expect(result?.textContent).toBe('Demo cannot send');
  });
});

describe('Chatter refusals', () => {
  it('names the Sessions an ambiguous recipient could mean', async () => {
    const send = async () => ({
      ...refusedSend('Two Agents are named reviewer'),
      candidates: [
        {
          sessionId: 's1',
          name: 'claude-1',
          harness: 'claude' as const,
          projectId: PROJECT,
          projectName: 'Alpha',
          handle: 'claude-1',
          state: 'live' as const,
        },
        {
          sessionId: 's2',
          name: 'codex-2',
          harness: 'codex' as const,
          projectId: PROJECT,
          projectName: 'Alpha',
          handle: 'codex-2',
          state: 'live' as const,
        },
      ],
    });
    const { container } = renderChatter(
      { status: 'ok', messages: [message('q', 'a', 'b', 10)] },
      { send }
    );
    fireEvent.click(container.querySelector('[data-chatter-row="q"]')!);
    const field = container.querySelector(
      '[data-chatter-field]'
    ) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'x' } });
    await act(async () => {
      fireEvent.submit(container.querySelector('[data-chatter-composer]')!);
    });
    const text =
      container.querySelector('[data-chatter-send-result]')?.textContent ?? '';
    expect(text).toContain('claude-1');
    expect(text).toContain('codex-2');
  });
});

function Dock({ onBack = () => {} }: { onBack?: () => void }) {
  const [tab, setTab] = useTeamDockTab();
  return (
    <TeamDock
      overlay={false}
      tab={tab}
      onTabChange={setTab}
      onBack={onBack}
      panels={[
        {
          id: 'roadmap',
          label: 'Roadmap',
          content: <div data-dock-focus tabIndex={-1} data-testid="roadmap" />,
        },
        {
          id: 'chatter',
          label: 'Chatter',
          badge: 3,
          badgeLabel: '3 unread',
          content: <div data-dock-focus tabIndex={-1} data-testid="chatter" />,
        },
      ]}
    />
  );
}

describe('Team dock', () => {
  it('shows one panel at a time and remembers the last tab across opens', () => {
    const first = render(<Dock />);
    expect(
      screen
        .getByTestId('chatter')
        .closest('[role="tabpanel"]')
        ?.hasAttribute('hidden')
    ).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: /Chatter/ }));
    expect(
      screen
        .getByTestId('roadmap')
        .closest('[role="tabpanel"]')
        ?.hasAttribute('hidden')
    ).toBe(true);
    first.unmount();
    resetTeamDockTabForTest();
    render(<Dock />);
    expect(
      screen
        .getByRole('tab', { selected: true })
        .getAttribute('data-team-dock-tab')
    ).toBe('chatter');
  });

  it('switches tabs with the arrow keys and badges a tab with its count', () => {
    render(<Dock />);
    const roadmap = screen.getByRole('tab', { name: /Roadmap/ });
    fireEvent.keyDown(roadmap, { key: 'ArrowRight' });
    expect(
      screen
        .getByRole('tab', { selected: true })
        .getAttribute('data-team-dock-tab')
    ).toBe('chatter');
    expect(screen.getByLabelText('3 unread')).toBeTruthy();
  });

  it('a plain summon keeps the remembered tab; a roadmap drill opens Roadmap', () => {
    render(<Dock />);
    fireEvent.click(screen.getByRole('tab', { name: /Chatter/ }));
    act(() => {
      requestTeamDockSummon();
      window.dispatchEvent(new CustomEvent(TEAM_DOCK_FOCUS_EVENT));
    });
    expect(
      screen
        .getByRole('tab', { selected: true })
        .getAttribute('data-team-dock-tab')
    ).toBe('chatter');
    act(() => {
      requestTeamDockSummon({ drillId: 'ENG-1' });
      window.dispatchEvent(new CustomEvent(TEAM_DOCK_FOCUS_EVENT));
    });
    expect(
      screen
        .getByRole('tab', { selected: true })
        .getAttribute('data-team-dock-tab')
    ).toBe('roadmap');
  });
});
