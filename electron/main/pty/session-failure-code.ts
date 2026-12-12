/** Filesystem errors contain private paths. Command errors can include the
 * full launch command and prompt. Only stable codes belong in diagnostics. */
export function sessionFailureCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9_]{1,63}$/.test(code)) return code;
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof SyntaxError) return 'SyntaxError';
  return 'unknown';
}
