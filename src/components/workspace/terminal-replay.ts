import { callBridge } from '@/lib/bridge';
import { reportPaneFailure } from './workspace-pane-boundary';

// Bound both fast streams of small events and a single large burst. Main
// owns the actual scrollback. If the replay doesn't cover the overflow, read
// a fresh snapshot instead of silently splicing two disjoint parts together.
const MAX_CHUNKS = 2048;
const MAX_CHARS = 512 * 1024;
const RETRY_DELAYS = [250, 1000];

export async function replayTerminal({
  api,
  sessionId,
  signal,
  onDispose,
  writeAt,
  painted,
}: {
  api: NonNullable<typeof window.electron>['pty'];
  sessionId: string;
  signal: AbortSignal;
  onDispose: (off: () => void) => void;
  writeAt: (data: string, cursor: number) => void;
  painted: (cursor: number) => void;
}): Promise<boolean> {
  let through: number | null = null;
  let droppedThrough = 0;
  let chars = 0;
  const pending: { data: string; cursor: number }[] = [];
  const clear = () => {
    pending.length = 0;
    chars = 0;
  };
  onDispose(
    api.onData(({ id, data, cursor }) => {
      if (id !== sessionId || signal.aborted) return;
      if (through !== null) {
        if (cursor > through) {
          writeAt(data, cursor);
          through = cursor;
        }
      } else if (
        pending.length >= MAX_CHUNKS ||
        chars + data.length > MAX_CHARS
      ) {
        clear();
        droppedThrough = cursor;
      } else {
        pending.push({ data, cursor });
        chars += data.length;
      }
    })
  );
  for (let attempt = 0; !signal.aborted; attempt += 1) {
    if (attempt > 0) {
      const delay = RETRY_DELAYS[attempt - 1];
      if (delay === undefined) break;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, delay);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
      if (signal.aborted) break;
    }
    const snapshot = await callBridge('pty.bufferSnapshot', () =>
      api.bufferSnapshot(sessionId)
    );
    if (signal.aborted) break;
    if (snapshot.status !== 'answered') continue;
    const catchup = await callBridge('pty.bufferSince', () =>
      api.bufferSince(sessionId, snapshot.value.cursor)
    );
    if (signal.aborted) break;
    if (catchup.status !== 'answered') continue;
    if (catchup.value.truncated || droppedThrough > catchup.value.cursor) {
      reportPaneFailure('Terminal replay fell behind the output stream');
      continue;
    }
    through = catchup.value.cursor;
    const text = snapshot.value.text + catchup.value.text;
    if (text) writeAt(text, through);
    else painted(through);
    for (const item of pending) {
      if (item.cursor <= through) continue;
      writeAt(item.data, item.cursor);
      through = item.cursor;
    }
    clear();
    return true;
  }
  return false;
}
