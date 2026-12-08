// The stream belongs to whoever asked for its ticket, so it must not open before the session has
// said who that is: a link that names another persona otherwise opens their tasks with nothing in them.
import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionProvider } from '../src/session/SessionProvider.tsx';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('session start', () => {
  it('asks for the stream ticket only after the session has answered', async () => {
    const asked: string[] = [];
    let signIn!: () => void;
    const signedIn = new Promise<void>((resolve) => (signIn = resolve));
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      if (url.includes('/v1/session')) {
        await signedIn;
        return json({ user: { id: 'u1', name: 'Dana Lee' }, tenant: { id: 't', institutionType: 'credit_union' }, apps: [], flags: {} });
      }
      return json(url.includes('ticket') ? { ticket: 'one' } : []);
    });
    vi.stubGlobal('WebSocket', class { readyState = 0; close() {} send() {} });

    const view = render(<SessionProvider>{null}</SessionProvider>);
    await waitFor(() => expect(asked.some((u) => u.includes('/v1/session'))).toBe(true));
    expect(asked.some((u) => u.includes('ticket'))).toBe(false);
    signIn();
    await waitFor(() => expect(asked.some((u) => u.includes('ticket'))).toBe(true));
    view.unmount();
  });
});
