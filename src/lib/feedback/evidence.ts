/**
 * Optional evidence for a report: the window screenshot and the app details.
 *
 * Both are read from the main process, and neither may hold the composer
 * (BUG-356): a capture that never answered kept ⌘⇧F from opening anything at
 * all. A read therefore ends one of three ways, and "did not answer" is its
 * own outcome rather than the same null an empty answer gives, so the
 * composer can say the evidence is missing instead of looking as if there
 * was none to collect.
 */
export type EvidenceRead<T> =
  | { status: 'answered'; value: T }
  | { status: 'failed' }
  | { status: 'unanswered' };

/** Main bounds its own capture at 3 s; this leaves room for its answer. */
export const FEEDBACK_CAPTURE_DEADLINE_MS = 4_000;
/** The details read is a few file tails; this is far past a healthy one. */
export const FEEDBACK_DETAILS_DEADLINE_MS = 10_000;

export function readEvidence<T>(
  read: () => Promise<T>,
  deadlineMs: number
): Promise<EvidenceRead<T>> {
  return new Promise(resolve => {
    const timer = setTimeout(
      () => resolve({ status: 'unanswered' }),
      deadlineMs
    );
    const settle = (outcome: EvidenceRead<T>) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    // The read starts now, in the caller's turn: a second ⌘⇧F in the same
    // tick must find the first capture already under way.
    let reading: Promise<T>;
    try {
      reading = read();
    } catch {
      settle({ status: 'failed' });
      return;
    }
    reading.then(
      value => settle({ status: 'answered', value }),
      () => settle({ status: 'failed' })
    );
  });
}
