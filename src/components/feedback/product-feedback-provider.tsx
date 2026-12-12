'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import {
  isCompatibleServiceProblemError,
  submitProductFeedback,
} from '@exawatt/core/distribution';
import { commandVerbMenuCommandId } from '@exawatt/core';
import { createOptionalClient } from '@/lib/supabase/client';
import { resolvedDistribution } from '@/lib/distribution/resolved';
import { runConfiguredService } from '@/lib/distribution/service-client';
import {
  PRODUCT_FEEDBACK_SCHEMA_VERSION,
  type ProductFeedbackRequest,
  type ProductFeedbackServiceRequestV1,
} from '@/lib/feedback/contract';
import {
  applyBuildMetadata,
  type FeedbackBuildInfo,
} from '@/lib/feedback/build-metadata';
import {
  createFeedbackStore,
  feedbackDelivery,
  type FeedbackAttempt,
  type FeedbackDraftPatch,
} from '@/lib/feedback/attempt-store';
import {
  classifyFeedbackFailure,
  feedbackDeliveryRecord,
  FeedbackNotConfiguredError,
  FeedbackSignedOutError,
  reportFeedbackDelivery,
  type FeedbackFailure,
} from '@/lib/feedback/delivery';
import {
  FEEDBACK_CAPTURE_DEADLINE_MS,
  FEEDBACK_DETAILS_DEADLINE_MS,
  readEvidence,
} from '@/lib/feedback/evidence';
import {
  readFeedbackImage,
  validateFeedbackImageFiles,
} from '@/lib/feedback/image';
import { useLatestRequest } from '@/hooks/use-latest-request';
import { registerHeldState } from '@/lib/app-lifecycle/held-state';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { COMFORTABLE_OVERLAY_CONTENT_CLASS } from '@/components/ui/overlay-presentation';
import { FeedbackComposerView } from './feedback-composer-view';
import {
  resolveQuickDiagnostics,
  withDiagnostics,
} from './quick-capture-payload';
import { analyticsSurface, captureAnalyticsEvent } from '@/lib/analytics';
import {
  FEEDBACK_SUBMITTED_EVENT,
  OPEN_QUICK_FEEDBACK_EVENT,
  sampleQuickFeedbackAttribution,
  type QuickFeedbackDetail,
  type QuickFeedbackKind,
} from './quick-feedback-events';
import { rememberFocus, type FocusReturn } from '@/lib/shortcuts/back-out';

interface ContextRating {
  durableSessionId: string;
  label: string;
  sentiment: -1 | 1;
  betterLabel?: string | null;
  projectName?: string | null;
}
interface FeedbackContextValue {
  isAvailable: boolean;
  isAuthenticated: boolean;
  openFeedback: () => void;
  openQuickCapture: (kind?: QuickFeedbackKind) => void;
  submitContextRating: (rating: ContextRating) => Promise<boolean>;
}
const ProductFeedbackContext = createContext<FeedbackContextValue | null>(null);
/** A confirmed send needs no decision: acknowledge it, then get out of the way. */
const SENT_ACKNOWLEDGEMENT_MS = 1000;
const SUBMIT_FEEDBACK_MENU_COMMAND =
  commandVerbMenuCommandId('submit-feedback');
export const FEEDBACK_MENU_COMMAND_IDS: ReadonlySet<string> = new Set([
  SUBMIT_FEEDBACK_MENU_COMMAND,
]);

function currentContext() {
  const attribution = sampleQuickFeedbackAttribution();
  return {
    schemaVersion: 1,
    url: window.location.href,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    projectName: attribution?.projectName ?? null,
    durableSessionId: attribution?.durableSessionId ?? null,
  };
}
/** Counts a failed send under its own class: a timeout, a dropped
 *  connection and a sign-in error are three different numbers (BUG-356). */
function countFailure(failure: FeedbackFailure) {
  if (!failure.analytics) return;
  captureAnalyticsEvent({
    name: 'hosted_call_failed',
    surface: analyticsSurface(),
    service: 'product_feedback',
    failure: failure.analytics,
    statusCode: failure.failure === 'problem' ? failure.status : null,
  });
}

const FEEDBACK_LIMIT = 'This account reached the feedback limit.';

/** What the composer says for a send that proved nothing was saved. */
function refusalMessage(failure: FeedbackFailure): string {
  if (failure.status === 429) return FEEDBACK_LIMIT;
  if (failure.failure === 'too-large')
    return 'This feedback is too large to send. Choose a smaller image.';
  if (failure.failure === 'signed-out') return 'Sign in to send this report.';
  if (failure.cause === 'signed-out')
    return 'Your sign-in expired. Sign in again, then send this report again.';
  return 'Your feedback wasn’t accepted. Review it before trying again.';
}

interface HeldFeedbackDraft {
  /** Drafts belong to an account: another sign-in never sees this one. */
  account: string;
  kind: 'general' | 'bug' | 'idea';
  message: string;
}

const HELD_DRAFT_MAX = 20_000;

function parseHeldFeedbackDraft(value: unknown): HeldFeedbackDraft | null {
  if (!value || typeof value !== 'object') return null;
  const { account, kind, message } = value as Record<string, unknown>;
  if (typeof account !== 'string' || !account) return null;
  if (kind !== 'general' && kind !== 'bug' && kind !== 'idea') return null;
  if (typeof message !== 'string' || !message.trim()) return null;
  return { account, kind, message: message.slice(0, HELD_DRAFT_MAX) };
}

export function ProductFeedbackProvider({ children }: { children: ReactNode }) {
  const distribution = useMemo(() => resolvedDistribution(), []);
  const feedbackEndpoint = distribution.services.productFeedback;
  const feedbackAvailable = feedbackEndpoint !== null;
  const store = useMemo(() => createFeedbackStore(), []);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );
  const draft = snapshot.drafts.composer;
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [open, setOpen] = useState(false);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const assignInput = useCallback((node: HTMLTextAreaElement | null) => {
    inputRef.current = node;
  }, []);
  const [error, setError] = useState<string | null>(null);
  // The limit belongs to this account, even after closing or editing the draft.
  // Expiry only enables another deliberate send, never an automatic replay.
  const [retryAt, setRetryAt] = useState<number | null>(null);
  useEffect(() => {
    if (retryAt === null) return;
    const timer = window.setTimeout(
      () => setRetryAt(null),
      retryAt - Date.now()
    );
    return () => window.clearTimeout(timer);
  }, [retryAt]);
  const [activeAttemptId, setActiveAttemptId] = useState<string | null>(null);
  // Independent channels cannot unlock another channel's unfinished evidence.
  const [preparing, setPreparing] = useState({
    capture: false,
    diagnostics: false,
    image: false,
  });
  const tokenRef = useRef<string | null>(null);
  const accountRef = useRef<string | null>(null);
  const buildRef = useRef<FeedbackBuildInfo | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const openingRef = useRef<string | null>(null);
  const temporaryCaptureRef = useRef(false);
  const [temporaryCapture, setTemporaryCapture] = useState(false);
  // Where the draft was when the composer stepped aside for a capture.
  const stepAsideRef = useRef<FocusReturn | null>(null);
  const captureReads = useLatestRequest();
  const imageReads = useLatestRequest();
  const [captureAvailable, setCaptureAvailable] = useState(false);
  const invalidateReads = useCallback(() => {
    captureReads.invalidate();
    imageReads.invalidate();
    openingRef.current = null;
  }, [captureReads, imageReads]);

  // Build facts stamp a report when they are known. A read that failed or
  // has not answered is asked again the next time the composer opens, so one
  // bad read at launch does not strip them from every report in a long run.
  const readBuildInfo = useCallback(() => {
    if (buildRef.current) return;
    void window.electron?.app
      ?.getBuildInfo?.()
      .then(value => {
        buildRef.current = value;
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    setCaptureAvailable(!!window.electron?.feedback?.captureScreenshot);
    readBuildInfo();
    return () => store.reset();
  }, [store, readBuildInfo]);
  // BUG-260: an unsent report survives Restart to Update. Text and kind
  // only: a screenshot or diagnostics belong to the moment they captured.
  // It waits for its own account's session, because signing in resets the
  // draft and a different account must never see it.
  const heldDraftRef = useRef<HeldFeedbackDraft | null>(null);
  const applyHeldDraft = useCallback(() => {
    const held = heldDraftRef.current;
    if (!held || !accountRef.current) return;
    heldDraftRef.current = null;
    if (held.account !== accountRef.current) return;
    if (!store.getSnapshot().drafts.composer.message.trim()) {
      store.updateDraft('composer', { kind: held.kind, message: held.message });
    }
  }, [store]);
  useEffect(
    () =>
      registerHeldState<HeldFeedbackDraft>('feedback-draft', {
        capture: () => {
          const account = accountRef.current;
          const { kind, message } = store.getSnapshot().drafts.composer;
          return account && message.trim() ? { account, kind, message } : null;
        },
        parse: parseHeldFeedbackDraft,
        restore: held => {
          heldDraftRef.current = held;
          applyHeldDraft();
        },
      }),
    [store, applyHeldDraft]
  );
  const syncSession = useCallback(
    (session: Session | null) => {
      if (
        !session &&
        window.electron?.feedback?.testMode &&
        tokenRef.current?.startsWith('test-')
      )
        return;
      const token = session?.access_token ?? null;
      const account = session?.user?.id ?? null;
      if (accountRef.current !== account || !token) {
        store.reset();
        setRetryAt(null);
        invalidateReads();
        setOpen(false);
        setPreparing({ capture: false, diagnostics: false, image: false });
        setError(null);
        setActiveAttemptId(null);
        accountRef.current = account;
        temporaryCaptureRef.current = false;
        setTemporaryCapture(false);
      }
      if (token) applyHeldDraft();
      tokenRef.current = token;
      const authenticated = !!account && !!token;
      setIsAuthenticated(authenticated);
      void window.electron?.pty?.setContextAuth?.(token);
      void window.electron?.feedback?.setAuthenticated(authenticated);
    },
    [store, invalidateReads, applyHeldDraft]
  );
  useEffect(() => {
    if (!feedbackEndpoint) {
      syncSession(null);
      return;
    }
    const supabase = createOptionalClient(distribution);
    if (!supabase) {
      syncSession(null);
      return;
    }
    const { data: subscription } = supabase.auth.onAuthStateChange(
      (_event: AuthChangeEvent, session: Session | null) => syncSession(session)
    );
    return () => subscription.subscription.unsubscribe();
  }, [distribution, feedbackEndpoint, syncSession]);
  useEffect(() => {
    if (!feedbackEndpoint || !window.electron?.feedback?.testMode) return;
    const install = (event: Event) => {
      const token = (event as CustomEvent<{ accessToken?: unknown }>).detail
        ?.accessToken;
      if (typeof token !== 'string' || !token) return;
      tokenRef.current = token;
      setIsAuthenticated(true);
      void window.electron?.pty?.setContextAuth?.(token);
      void window.electron?.feedback?.setAuthenticated(true);
    };
    window.addEventListener('exawatt:test-feedback-auth', install);
    return () =>
      window.removeEventListener('exawatt:test-feedback-auth', install);
  }, [feedbackEndpoint]);

  const rememberInvoker = useCallback(() => {
    if (open || temporaryCaptureRef.current) return;
    const target = document.activeElement;
    // Radix retains the same editor during its real exit animation. Reopening
    // it must retain the work origin rather than save its own closing input.
    if (
      restoreFocusRef.current?.isConnected &&
      editorRef.current?.isConnected &&
      (target === document.body ||
        (target instanceof Node && editorRef.current.contains(target)))
    )
      return;
    restoreFocusRef.current =
      target instanceof HTMLElement &&
      target !== document.body &&
      target.isConnected
        ? target
        : null;
  }, [open]);
  const restoreFocus = useCallback((event: Event) => {
    if (temporaryCaptureRef.current) {
      event.preventDefault();
      return;
    }
    const target = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (!target?.isConnected) return;
    event.preventDefault();
    target.focus({ preventScroll: true });
  }, []);
  const closeEditor = useCallback(() => {
    invalidateReads();
    setPreparing({ capture: false, diagnostics: false, image: false });
    setOpen(false);
    const attempt = store
      .getSnapshot()
      .attempts.find(value => value.id === activeAttemptId);
    if (attempt?.status === 'sent') {
      store.dismissAttempt(attempt.id);
      setActiveAttemptId(null);
    }
  }, [invalidateReads, store, activeAttemptId]);
  const patch = useCallback(
    (next: FeedbackDraftPatch) => {
      store.updateDraft('composer', next);
      setError(null);
    },
    [store]
  );

  const openComposer = useCallback(
    (kind: QuickFeedbackKind, surface: string) => {
      if (
        !feedbackAvailable ||
        !tokenRef.current ||
        openingRef.current ||
        temporaryCaptureRef.current
      )
        return;
      rememberInvoker();
      readBuildInfo();
      const state = store.getSnapshot();
      const active = state.attempts.find(
        attempt => attempt.id === activeAttemptId
      );
      // A send confirmed while closed is finished; reopening starts the next report.
      if (active?.status === 'sent') {
        store.dismissAttempt(active.id);
        setActiveAttemptId(null);
      }
      const existing =
        (active?.status === 'sent' ? undefined : active) ??
        state.attempts.find(
          attempt =>
            attempt.status !== 'sent' &&
            attempt.draftId === state.drafts.composer.id
        );
      if (existing) {
        setActiveAttemptId(existing.id);
        setOpen(true);
        return;
      }
      const current = store.getSnapshot().drafts.composer;
      if (current.context) {
        setOpen(true);
        return;
      }
      store.updateDraft('composer', {
        kind,
        context: currentContext(),
        surface,
      });
      const ticket = captureReads.begin();
      openingRef.current = current.id;
      setPreparing(value => ({ ...value, capture: true, diagnostics: true }));
      // Each read has its own deadline, so neither can hold the composer
      // (BUG-356). Where there is no desktop bridge there is nothing to read,
      // which is not a failure to say anything about.
      const readDetails = window.electron?.app?.getDiagnosticsReport;
      const diagnostics = readDetails
        ? readEvidence(() => readDetails(true), FEEDBACK_DETAILS_DEADLINE_MS)
        : null;
      const capture = window.electron?.feedback?.captureScreenshot;
      void (async () => {
        const shot = capture
          ? await readEvidence(capture, FEEDBACK_CAPTURE_DEADLINE_MS)
          : null;
        if (
          !ticket.current ||
          !tokenRef.current ||
          store.getSnapshot().drafts.composer.id !== current.id
        )
          return;
        if (shot?.status === 'answered' && shot.value)
          store.updateDraft('composer', {
            image: {
              dataUrl: shot.value,
              name: 'Window screenshot',
              source: 'capture',
            },
            attachImage: kind === 'bug',
          });
        openingRef.current = null;
        setOpen(true);
        setPreparing(value => ({ ...value, capture: false }));
        // Only a bug report attaches the screenshot and the details by
        // default, so only there is their absence something to act on.
        const shotMissing =
          !!shot && shot.status !== 'answered' && kind === 'bug';
        if (shotMissing)
          setError(
            'No screenshot was captured. Add one with Screenshot or Attach image.'
          );
        const report = await diagnostics;
        if (ticket.current)
          setPreparing(value => ({ ...value, diagnostics: false }));
        if (
          !ticket.current ||
          !tokenRef.current ||
          store.getSnapshot().drafts.composer.id !== current.id
        )
          return;
        const details = report?.status === 'answered' ? report.value : null;
        store.updateDraft('composer', {
          diagnostics: details ?? null,
          attachDiagnostics: kind === 'bug' && !!details,
        });
        if (report && report.status !== 'answered' && kind === 'bug')
          setError(
            shotMissing
              ? 'No screenshot or app details were collected. Add a screenshot with Screenshot or Attach image.'
              : 'App details couldn’t be collected. This report sends without them.'
          );
      })();
    },
    [
      feedbackAvailable,
      captureReads,
      rememberInvoker,
      readBuildInfo,
      store,
      activeAttemptId,
    ]
  );
  const openQuickCapture = useCallback(
    (kind: QuickFeedbackKind = 'general') =>
      openComposer(kind, 'quick-capture'),
    [openComposer]
  );
  const openFeedback = useCallback(
    () => openComposer('general', window.location.pathname || 'unknown'),
    [openComposer]
  );
  useEffect(
    () =>
      window.electron?.menu?.onCommand(command => {
        if (command === SUBMIT_FEEDBACK_MENU_COMMAND) openFeedback();
      }),
    [openFeedback]
  );
  useEffect(() => {
    const onOpen = (event: Event) =>
      openQuickCapture(
        (event as CustomEvent<QuickFeedbackDetail>).detail?.kind ?? 'general'
      );
    window.addEventListener(OPEN_QUICK_FEEDBACK_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_QUICK_FEEDBACK_EVENT, onOpen);
  }, [openQuickCapture]);

  const upload = useCallback(
    async (request: ProductFeedbackRequest) => {
      const token = tokenRef.current;
      if (!token) throw new FeedbackSignedOutError();
      const result = await runConfiguredService(feedbackEndpoint, endpoint =>
        submitProductFeedback(endpoint, token, {
          schemaVersion: PRODUCT_FEEDBACK_SCHEMA_VERSION,
          ...request,
        } satisfies ProductFeedbackServiceRequestV1)
      );
      if (!result.configured) throw new FeedbackNotConfiguredError();
      return result.value;
    },
    [feedbackEndpoint]
  );
  const executeAttempt = useCallback(
    async (attempt: FeedbackAttempt) => {
      // Every send that does not simply end `sent` leaves a record in main's
      // log: the renderer posts to the hosted route itself, so nothing else
      // would know (BUG-356).
      const startedAt = Date.now();
      const { request, sends } = attempt;
      try {
        const receipt = await upload(request);
        if (store.complete(attempt.id, receipt))
          window.dispatchEvent(new CustomEvent(FEEDBACK_SUBMITTED_EVENT));
        const partial = feedbackDelivery(request, receipt) === 'partial';
        if (partial || sends > 1)
          reportFeedbackDelivery(
            feedbackDeliveryRecord({
              outcome: partial ? 'partial' : 'sent-after-retry',
              request,
              sends,
              durationMs: Date.now() - startedAt,
              duplicate: receipt.duplicate,
            })
          );
      } catch (cause) {
        const failure = classifyFeedbackFailure(cause, navigator.onLine);
        countFailure(failure);
        // A refused retry cannot prove an earlier lost response saved nothing.
        const certainty =
          attempt.failureOutcome === 'unconfirmed' && !attempt.receipt
            ? 'unconfirmed'
            : failure.certainty;
        reportFeedbackDelivery(
          feedbackDeliveryRecord({
            outcome: 'failed',
            request,
            sends,
            durationMs: Date.now() - startedAt,
            failure,
            certainty,
          })
        );
        const retained = store.fail(
          attempt.id,
          failure.failure === 'too-large'
            ? refusalMessage(failure)
            : attempt.receipt
              ? failure.retryable
                ? 'Your feedback is saved. The image hasn’t been confirmed.'
                : 'Your feedback is saved. Finish without the image.'
              : certainty === 'not_accepted'
                ? refusalMessage(failure)
                : 'Your feedback is kept here. We couldn’t confirm it was saved.',
          failure.retryable,
          certainty,
          failure.cause
        );
        // A late response for a signed-out account cannot pause its successor.
        if (
          retained &&
          isCompatibleServiceProblemError(cause) &&
          cause.status === 429 &&
          cause.retryAfterSeconds !== null
        ) {
          setRetryAt(Date.now() + cause.retryAfterSeconds * 1000);
        }
      }
    },
    [store, upload]
  );
  const finishWithoutImage = useCallback(
    (id: string) => {
      if (!store.finishWithoutImage(id)) return;
      const attempt = store
        .getSnapshot()
        .attempts.find(value => value.id === id);
      if (attempt)
        reportFeedbackDelivery(
          feedbackDeliveryRecord({
            outcome: 'sent-without-image',
            request: attempt.request,
            sends: attempt.sends,
            durationMs: null,
          })
        );
    },
    [store]
  );
  const send = useCallback(() => {
    if (
      retryAt !== null ||
      !open ||
      preparing.capture ||
      preparing.image ||
      !tokenRef.current
    )
      return;
    const current = store.getSnapshot().drafts.composer;
    if (!current.message.trim()) {
      setError('Add your feedback.');
      return;
    }
    const diagnostics = resolveQuickDiagnostics(
      current.kind,
      current.attachDiagnostics,
      current.diagnostics
    );
    const fitted = withDiagnostics(
      current.context ?? currentContext(),
      diagnostics
    );
    // He chose to include app details. A report that cannot carry them is
    // not sent as though it did (BUG-356).
    if (fitted.details === 'omitted') {
      setError(
        'App details are too large to send. Turn off Include app details.'
      );
      return;
    }
    const request = applyBuildMetadata(
      {
        kind: current.kind,
        message: current.message.trim(),
        surface: current.surface ?? 'quick-capture',
        context: fitted.context,
        attachment:
          current.attachImage && current.image
            ? { dataUrl: current.image.dataUrl, name: current.image.name }
            : null,
        platform: window.electron?.platform ?? navigator.platform,
      },
      buildRef.current
    );
    // Optional reads must not advance draft revision after this frozen write.
    // Cancelling evidence collection never cancels the accepted submission.
    invalidateReads();
    setPreparing({ capture: false, diagnostics: false, image: false });
    const attempt = store.start('composer', request);
    if (!attempt) {
      setError(
        store.getSnapshot().attempts.some(value => value.status === 'sending')
          ? 'Still sending. New draft kept.'
          : 'Review your feedback before trying again.'
      );
      return;
    }
    setActiveAttemptId(attempt.id);
    void executeAttempt(attempt);
  }, [open, preparing, store, executeAttempt, invalidateReads, retryAt]);
  const retry = useCallback(
    (id: string) => {
      // No account check here: a retry with nobody signed in fails as
      // `signed-out`, which tells the user to sign in and is recorded, where
      // returning early left the button doing nothing (BUG-356).
      if (retryAt !== null) return;
      const attempt = store.retry(id);
      if (attempt) void executeAttempt(attempt);
    },
    [store, executeAttempt, retryAt]
  );
  const editAttempt = useCallback(
    (attempt: FeedbackAttempt) => {
      if (!tokenRef.current || !store.editAttempt(attempt.id)) return;
      rememberInvoker();
      setActiveAttemptId(null);
      setError(null);
      setOpen(true);
      inputRef.current?.focus({ preventScroll: true });
    },
    [store, rememberInvoker]
  );

  const imageFiles = useCallback(
    async (files: File[]) => {
      let file: File | null;
      try {
        file = validateFeedbackImageFiles(files);
      } catch (cause) {
        setError((cause as Error).message);
        return;
      }
      if (!file) return;
      const ticket = imageReads.begin();
      const draftId = store.getSnapshot().drafts.composer.id;
      setPreparing(value => ({ ...value, image: true }));
      try {
        const image = await readFeedbackImage(file);
        if (
          ticket.current &&
          tokenRef.current &&
          store.getSnapshot().drafts.composer.id === draftId
        )
          patch({ image, attachImage: true });
      } catch (cause) {
        if (ticket.current) setError((cause as Error).message);
      } finally {
        if (ticket.current) setPreparing(value => ({ ...value, image: false }));
      }
    },
    [store, imageReads, patch]
  );
  const captureImage = useCallback(async () => {
    const capture = window.electron?.feedback?.captureScreenshot;
    if (!capture || preparing.capture || preparing.image || activeAttemptId)
      return;
    const ticket = imageReads.begin();
    const draftId = store.getSnapshot().drafts.composer.id;
    temporaryCaptureRef.current = true;
    setTemporaryCapture(true);
    setPreparing(value => ({ ...value, image: true }));
    // The composer steps aside for the capture and comes back to the draft's
    // own caret and selection, wherever focus was when it left (BUG-284).
    stepAsideRef.current = rememberFocus(inputRef.current);
    setOpen(false);
    // Capture closures skip exit motion. Two paints ensure the overlay is gone.
    await new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    try {
      // The composer is closed while this runs, so a capture that never
      // answers must still bring it back.
      const shot = await readEvidence(capture, FEEDBACK_CAPTURE_DEADLINE_MS);
      if (shot.status !== 'answered') {
        if (ticket.current) setError('Capture failed. Choose an image.');
      } else if (
        ticket.current &&
        tokenRef.current &&
        store.getSnapshot().drafts.composer.id === draftId
      )
        patch({
          image: {
            dataUrl: shot.value,
            name: 'Window screenshot',
            source: 'capture',
          },
          attachImage: true,
        });
    } finally {
      if (ticket.current && tokenRef.current) {
        temporaryCaptureRef.current = false;
        setTemporaryCapture(false);
        setPreparing(value => ({ ...value, image: false }));
        setOpen(true);
      } else {
        stepAsideRef.current = null;
      }
    }
  }, [preparing, store, imageReads, patch, activeAttemptId]);

  const submitContextRating = useCallback(
    async (rating: ContextRating) => {
      if (!feedbackAvailable || !tokenRef.current) return false;
      const submittingAccount = accountRef.current;
      const correction =
        rating.betterLabel?.replace(/\s+/g, ' ').trim() || null;
      if (
        correction &&
        !(await window.electron?.pty?.correctContext?.(
          rating.durableSessionId,
          correction
        ))
      )
        return false;
      if (!tokenRef.current || accountRef.current !== submittingAccount)
        return false;
      const request = {
        ...applyBuildMetadata(
          {
            kind: 'context_label' as const,
            sentiment: rating.sentiment,
            message: correction,
            surface: 'workspace-tab-strip',
            context: {
              schemaVersion: 1,
              durableSessionId: rating.durableSessionId,
              shownLabel: rating.label,
              betterLabel: correction,
              projectName: rating.projectName ?? null,
            },
            platform: window.electron?.platform ?? navigator.platform,
          },
          buildRef.current
        ),
        idempotencyKey: crypto.randomUUID(),
      };
      const startedAt = Date.now();
      try {
        await upload(request);
        window.dispatchEvent(new CustomEvent(FEEDBACK_SUBMITTED_EVENT));
        return true;
      } catch (cause) {
        const failure = classifyFeedbackFailure(cause, navigator.onLine);
        countFailure(failure);
        reportFeedbackDelivery(
          feedbackDeliveryRecord({
            outcome: 'failed',
            request,
            sends: 1,
            durationMs: Date.now() - startedAt,
            failure,
          })
        );
        return false;
      }
    },
    [feedbackAvailable, upload]
  );
  const contextValue = useMemo<FeedbackContextValue>(
    () => ({
      isAvailable: feedbackAvailable,
      isAuthenticated,
      openFeedback,
      openQuickCapture,
      submitContextRating,
    }),
    [
      feedbackAvailable,
      isAuthenticated,
      openFeedback,
      openQuickCapture,
      submitContextRating,
    ]
  );
  const pending = snapshot.attempts.some(
    attempt => attempt.status === 'sending'
  );
  const cannotRetryCurrent = snapshot.attempts.some(
    attempt =>
      attempt.draftId === draft.id &&
      attempt.draftRevision === draft.revision &&
      attempt.status === 'error' &&
      !attempt.retryable
  );
  const activeAttempt =
    snapshot.attempts.find(attempt => attempt.id === activeAttemptId) ?? null;
  const acknowledgedAttemptId =
    open && activeAttempt?.status === 'sent' ? activeAttempt.id : null;
  useEffect(() => {
    if (!acknowledgedAttemptId) return;
    const timer = window.setTimeout(closeEditor, SENT_ACKNOWLEDGEMENT_MS);
    return () => window.clearTimeout(timer);
  }, [acknowledgedAttemptId, closeEditor]);
  return (
    <ProductFeedbackContext.Provider value={contextValue}>
      {children}
      <Dialog
        open={open}
        onOpenChange={next => {
          if (!next) closeEditor();
        }}
      >
        <DialogContent
          ref={editorRef}
          motion={temporaryCapture ? 'none' : 'auto'}
          className={`${COMFORTABLE_OVERLAY_CONTENT_CLASS} sm:max-w-lg`}
          showCloseButton
          // The close affordance has a reserved input-space footprint.
          primaryAction={{
            none: 'Feedback sends Return from its composer; focused controls keep native activation.',
          }}
          onCloseAutoFocus={restoreFocus}
          onOpenAutoFocus={event => {
            event.preventDefault();
            const stepAside = stepAsideRef.current;
            stepAsideRef.current = null;
            if (!stepAside?.restore(inputRef.current))
              inputRef.current?.focus({ preventScroll: true });
          }}
        >
          <DialogTitle className="sr-only">Submit feedback</DialogTitle>
          <DialogDescription className="sr-only">
            Return sends feedback. Shift Return adds a line.
          </DialogDescription>
          <FeedbackComposerView
            dialogSemantics={false}
            autoFocus={false}
            inputRef={assignInput}
            className="w-full border-0 bg-transparent shadow-none"
            attempt={activeAttempt}
            onRetry={retry}
            onEdit={editAttempt}
            onFinishWithoutImage={finishWithoutImage}
            kind={draft.kind}
            onKindChange={kind => patch({ kind })}
            message={draft.message}
            onMessageChange={message => patch({ message })}
            screenshot={draft.image?.dataUrl ?? null}
            attachmentName={draft.image?.name}
            attachScreenshot={draft.attachImage}
            onAttachScreenshotChange={attachImage => patch({ attachImage })}
            diagnostics={draft.diagnostics}
            attachDiagnostics={draft.attachDiagnostics}
            onAttachDiagnosticsChange={attachDiagnostics =>
              patch({ attachDiagnostics })
            }
            error={error}
            busy={preparing.capture || preparing.image}
            diagnosticsPreparing={preparing.diagnostics}
            rateLimitNotice={
              retryAt === null
                ? null
                : `${FEEDBACK_LIMIT} Try again after ${new Date(retryAt).toLocaleString()}.`
            }
            sendDisabled={pending || cannotRetryCurrent || retryAt !== null}
            onImageFiles={files => void imageFiles(files)}
            onCaptureImage={
              captureAvailable ? () => void captureImage() : undefined
            }
            onRemoveImage={() => patch({ image: null, attachImage: false })}
            onSubmit={send}
            onDismiss={closeEditor}
          />
        </DialogContent>
      </Dialog>
    </ProductFeedbackContext.Provider>
  );
}
export function useProductFeedback(): FeedbackContextValue {
  const value = useContext(ProductFeedbackContext);
  if (!value)
    throw new Error(
      'useProductFeedback must be used inside ProductFeedbackProvider'
    );
  return value;
}
export function useOptionalProductFeedback(): FeedbackContextValue | null {
  return useContext(ProductFeedbackContext);
}
