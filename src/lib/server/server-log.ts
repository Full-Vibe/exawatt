import { failureCause } from './failure-cause';

type ServerLogValue = string | number | boolean | null | undefined;

/**
 * One structured line for a server-side failure that does not end a request:
 * a refund that could not be made, a download that could not be counted, a
 * published copy that could not be read (BUG-363). These were `catch {}`
 * blocks that answered with a fallback and left nothing behind.
 *
 * `event` is a fixed dotted name. The cause is reduced to a bounded machine
 * word by `failureCause`, so no message, row, token or URL is written.
 */
export function recordServerFailure(
  event: string,
  cause: unknown,
  fields: Record<string, ServerLogValue> = {}
): void {
  console.error(
    JSON.stringify({ ...fields, event, cause: failureCause(cause) })
  );
}
