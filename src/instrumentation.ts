import type { Instrumentation } from 'next';

/**
 * One structured line for every error the Next.js server catches: a page or
 * layout that threw while rendering, a route handler, a server action, the
 * proxy (BUG-363). Before this file the only trace of such an error was
 * whatever the platform printed, with nothing to search for.
 *
 * What is written is deliberately small. `routePath` is the route's file
 * pattern, not the URL, so a query string (an invite code, an analytics id)
 * never reaches the log. An error's message can quote a row or a person's
 * text, so only its name and React's digest are kept; the digest is what the
 * error page shows, and joins a report to this line.
 */
export const onRequestError: Instrumentation.onRequestError = (
  error,
  request,
  context
) => {
  // Redirect digests can contain the full destination, including its query.
  const digest =
    typeof error === 'object' &&
    error !== null &&
    'digest' in error &&
    typeof error.digest === 'string' &&
    /^\d{1,20}$/.test(error.digest)
      ? error.digest
      : undefined;
  console.error(
    JSON.stringify({
      event: 'request-error',
      route: context.routePath,
      routeType: context.routeType,
      method: request.method,
      error:
        error instanceof Error && /^[A-Za-z]{0,40}Error$/.test(error.name)
          ? error.name
          : 'unknown',
      ...(digest === undefined ? {} : { digest }),
      ...(context.revalidateReason
        ? { revalidateReason: context.revalidateReason }
        : {}),
    })
  );
};
