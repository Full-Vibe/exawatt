import { describe, expect, it } from 'vitest';
import { isStartupRetryRequest, launchScreenUrl } from './launch-screen';
import { THEME_BOOTSTRAP_REGISTRY } from './generated-theme-bootstrap';

describe('launch screen', () => {
  it('is a self-contained, accessible, reduced-motion-safe first frame', () => {
    const url = launchScreenUrl();
    expect(url.startsWith('data:text/html;charset=UTF-8,')).toBe(true);

    const html = decodeURIComponent(url.split(',')[1]);
    expect(html).toContain('data-exawatt-launch');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('prefers-reduced-motion: reduce');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:\/\//);
  });

  it('uses the resolved bootstrap colors before renderer hydration', () => {
    const html = decodeURIComponent(
      launchScreenUrl(THEME_BOOTSTRAP_REGISTRY['exawatt-air-light']).split(
        ','
      )[1]
    );
    expect(html).toContain('<meta name="color-scheme" content="light"');
    expect(html).toContain('--surface: #F3F5F2');
    expect(html).toContain('--ink: #18211D');
    expect(html).toContain('--signal: #087F6E');
  });

  it('renders the resolved distribution name without allowing HTML injection', () => {
    const html = decodeURIComponent(
      launchScreenUrl(
        THEME_BOOTSTRAP_REGISTRY['exawatt-classic-dark'],
        'Acme <Agents>'
      ).split(',')[1]
    );
    expect(html).toContain('<title>Acme &lt;Agents&gt; — Starting</title>');
    expect(html).toContain('<h1>ACME &lt;AGENTS&gt;</h1>');
    expect(html).not.toContain('<Agents>');
    expect(html).toContain('stage.label || "Starting Acme \\u003cAgents>"');
  });

  // BUG-365 (11.2): a failed startup was a dead end. The document has no
  // bridge, so it asks by changing its fragment, which main hears.
  it('offers Try Again only on a failed stage, and asks main with a new fragment each time', () => {
    const url = launchScreenUrl();
    const html = decodeURIComponent(url.split(',')[1]);
    const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
    const listeners: Array<() => void> = [];
    const element = () => ({
      textContent: '',
      hidden: true,
      style: {} as Record<string, string>,
      addEventListener: (_event: string, listener: () => void) =>
        void listeners.push(listener),
    });
    const elements: Record<string, ReturnType<typeof element>> = {};
    const document = {
      body: { dataset: {} as Record<string, string> },
      getElementById: (id: string) => (elements[id] ??= element()),
    };
    // Chromium blocks top-level data: navigations, even a location.hash
    // assignment. Only a same-document history change reaches main.
    let current = url;
    const window = {
      location: { hash: '' },
      history: {
        replaceState(_state: unknown, _title: string, target: string) {
          current = new URL(target, current).href;
        },
      },
      exawattSetStartupStage: undefined as
        | ((stage: Record<string, unknown>) => void)
        | undefined,
    };
    new Function('document', 'window', script)(document, window);
    const retry = elements['startup-retry'];

    window.exawattSetStartupStage!({ progress: 0.5, label: 'a', detail: 'b' });
    expect(retry.hidden).toBe(true);
    const asked = new Set<string>();
    for (let click = 0; click < 2; click += 1) {
      window.exawattSetStartupStage!({
        progress: 0.5,
        label: 'a',
        detail: 'b',
        failed: true,
      });
      expect(retry.hidden).toBe(false);
      for (const listener of listeners) listener();
      expect(retry.hidden).toBe(true);
      expect(current.split('#')[0]).toBe(url);
      expect(isStartupRetryRequest(current)).toBe(true);
      asked.add(current);
    }
    expect(asked.size).toBe(2);
    expect(isStartupRetryRequest(url)).toBe(false);
    expect(isStartupRetryRequest(`http://127.0.0.1:1/workspace#retry-1`)).toBe(
      false
    );
  });
});
