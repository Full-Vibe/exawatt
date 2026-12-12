import { describe, expect, it } from 'vitest';
import {
  bridgeTimeoutMessage,
  isBridgeTimeout,
  readBridgeTimeout,
} from './timeout';

/**
 * A bridge timeout reaches the page as an Error that Electron copied across
 * `contextBridge`. Each clone below is one way that copy can come out; the
 * recogniser has to read all of them, and nothing else.
 */
describe('the bridge timeout recogniser', () => {
  const thrown = new Error(bridgeTimeoutMessage('workspace:save', 15_000));
  const timeout = { channel: 'workspace:save', deadlineMs: 15_000 };

  it('reads the timeout from the error preload rejects with', () => {
    expect(readBridgeTimeout(thrown)).toEqual(timeout);
    expect(isBridgeTimeout(thrown)).toBe(true);
  });

  it('survives the copy contextBridge makes: the message alone, on a plain Error', () => {
    // Electron rebuilds the Error from `message`; custom properties and the
    // class are lost.
    class Custom extends Error {
      channel = 'workspace:save';
    }
    const original = new Custom(thrown.message);
    const copied = new Error(original.message);
    expect(copied).not.toHaveProperty('channel');
    expect(readBridgeTimeout(copied)).toEqual(timeout);
  });

  it('survives a structured clone, which drops custom properties too', () => {
    const original = Object.assign(new Error(thrown.message), {
      deadlineMs: 15_000,
    });
    const cloned = structuredClone(original);
    expect(cloned).not.toHaveProperty('deadlineMs');
    expect(readBridgeTimeout(cloned)).toEqual(timeout);
  });

  it('survives a prefix the other context adds to the message', () => {
    expect(
      readBridgeTimeout(new Error(`Uncaught Error: ${thrown.message}`))
    ).toEqual(timeout);
    expect(readBridgeTimeout({ message: thrown.message })).toEqual(timeout);
    expect(readBridgeTimeout(thrown.message)).toEqual(timeout);
  });

  it('reads no timeout into a failure main answered with, or into nothing', () => {
    const failures: unknown[] = [
      new Error(
        "Error invoking remote method 'workspace:save': Error: disk full"
      ),
      new Error('No answer in time'),
      new Error('(bridge-timeout not a channel 10)'),
      new Error('Invalid input: (bridge-timeout workspace:load 10)'),
      { message: 42 },
      'timeout',
      null,
      undefined,
      0,
    ];
    for (const failure of failures) {
      expect(readBridgeTimeout(failure)).toBeNull();
      expect(isBridgeTimeout(failure)).toBe(false);
    }
  });
});
