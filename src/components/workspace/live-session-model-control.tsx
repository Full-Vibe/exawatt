'use client';
import { sessionTabSource } from './harnesses';
import { useCallback } from 'react';
import { SessionModelControl } from './session-model-control';
import { SessionPermissionMode } from './session-permission-mode';
import type { SessionTab } from './use-workspace-state';
import type { SessionModelChange } from '@exawatt/core/desktop-bridge';
import { callBridge } from '@/lib/bridge';

export function LiveSessionModelControl({
  tab,
  busy,
  change,
}: {
  tab: SessionTab;
  busy: boolean;
  change: (id: string, choice: SessionModelChange) => Promise<void>;
}) {
  const source = sessionTabSource(tab);
  const harness = source.harness;
  const loadCatalog = useCallback(async () => {
    const api = window.electron?.pty;
    if (!api || !harness || harness === 'shell')
      throw new Error('Model catalog unavailable.');
    // The dialog shows one sentence for a catalog it could not load, so
    // both bad outcomes reject; `callBridge` has already logged which.
    const outcome = await callBridge('pty.listAgentModels', () =>
      api.listAgentModels(harness, tab.cwd)
    );
    if (outcome.status === 'answered') return outcome.value;
    throw outcome.status === 'failed'
      ? outcome.error
      : new Error('Model catalog unanswered.');
  }, [harness, tab.cwd]);
  const apply = useCallback(
    (choice: SessionModelChange) => change(tab.id, choice),
    [change, tab.id]
  );
  const supported = harness === 'claude' || harness === 'codex';
  // The two launch axes a running Agent shows: the model (changeable) and
  // the permission mode it was started in (stated).
  return (
    <>
      <SessionPermissionMode mode={tab.launchPermissionMode} />
      <SessionModelControl
        loadCatalog={loadCatalog}
        apply={apply}
        initialModel={tab.launchModel}
        initialEffort={tab.launchEffort}
        unavailableReason={
          source.unavailableReason ??
          (!supported
            ? 'Change the model inside this Agent Source.'
            : !tab.sessionId
              ? 'Resume this Session to change its model.'
              : !tab.harnessSessionId
                ? 'Waiting for a saved conversation.'
                : busy
                  ? 'Available after the Agent and its delegated work finish.'
                  : undefined)
        }
      />
    </>
  );
}
