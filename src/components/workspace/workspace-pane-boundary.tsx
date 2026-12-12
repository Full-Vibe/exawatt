'use client';

import { Component, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { LAYOUT_CLASS, type PaneLayout } from './pane-layout';

/** Never put terminal output, paths, or a thrown payload in diagnostics. */
export function reportPaneFailure(message: string) {
  void window.electron?.app
    ?.reportRenderError?.({
      kind: 'error',
      message,
      stack: null,
      source: 'workspace-pane',
      pathname: window.location.pathname,
    })
    ?.catch(() => undefined);
}

/** The retry is scoped to this pane. A hidden tab stays hidden on failure. */
export function PaneRetry({
  message,
  retry,
}: {
  message: string;
  retry: () => void;
}) {
  return (
    <div
      role="alert"
      className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-hud-deep p-4 text-sm text-hud-text"
    >
      <p>{message}</p>
      <Button size="sm" variant="outline" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

export class WorkspacePaneBoundary extends Component<
  { layout: PaneLayout; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    reportPaneFailure('Workspace pane render failed');
  }

  render() {
    const { layout, children } = this.props;
    return this.state.failed ? (
      <div data-pane={layout} className={LAYOUT_CLASS[layout]}>
        <PaneRetry
          message="This tab couldn’t load."
          retry={() => this.setState({ failed: false })}
        />
      </div>
    ) : (
      children
    );
  }
}
