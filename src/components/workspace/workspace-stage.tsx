'use client';

/**
 * What the workspace stage shows for each hydration state (BUG-361).
 *
 * The first-run Start screen says "you have no Projects". That is only true
 * of a workspace whose saved layout has been read, so it is shown only when
 * hydration is ready and nothing is open. Until then the stage says it is
 * loading; a load that failed or went unanswered never reaches the stage,
 * because the workspace renders its recovery screen in place of everything.
 */
import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { WORKSPACE_HUD as HUD } from './workspace-theme';
import type { WorkspaceHydration } from './workspace-state/use-workspace-hydration';

type WorkspaceStageSurface = 'loading' | 'start' | 'panes';

export function workspaceStageSurface(
  hydration: WorkspaceHydration,
  hasActiveProject: boolean
): WorkspaceStageSurface {
  if (hasActiveProject) return 'panes';
  return hydration.status === 'ready' ? 'start' : 'loading';
}

/** A load is normally over before this could be read, so the line waits a
 *  moment before it appears instead of flashing on every launch. */
const LOADING_LINE_DELAY_MS = 400;

export function WorkspaceLoading() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), LOADING_LINE_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div
      data-workspace-loading
      role="status"
      aria-busy="true"
      className="flex h-full items-center justify-center gap-2 font-mono text-chrome-meta"
      style={{ color: HUD.textDim }}
    >
      {shown && (
        <>
          <LoaderCircle className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          Loading your workspace…
        </>
      )}
    </div>
  );
}
