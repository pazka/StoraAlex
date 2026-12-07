// Characterization of the rate limits as they are today (@fastify/rate-limit, SPEC §7:
// "rate-limited login + resolve"). Written before a bump of the plugin so that a change
// of its answers, headers or key shows up as a red test.
import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeApp, loginCookie, TEST_USER } from './helpers.ts';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const badLogin = (a: FastifyInstance, remoteAddress = '127.0.0.1') =>
  a.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress,
    payload: { username: TEST_USER, password: 'wrong-password' },
  });

describe('rate limits (current behaviour)', () => {
  it('login: 10 attempts per 15 minutes per client, the 11th is refused with 429', async () => {
    app = (await makeApp()).app;
    for (let i = 1; i <= 10; i++) {
      const res = await badLogin(app);
      expect(res.statusCode, `attempt ${i}`).toBe(401);
      expect(res.headers['x-ratelimit-limit']).toBe('10');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(10 - i));
    }
    const blocked = await badLogin(app);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['x-ratelimit-limit']).toBe('10');
    expect(blocked.headers['x-ratelimit-remaining']).toBe('0');
    // the window is 15 minutes: the client is told to wait up to 900 seconds
    const retryAfter = Number(blocked.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(890);
    expect(retryAfter).toBeLessThanOrEqual(900);
    expect(blocked.json()).toMatchObject({ statusCode: 429, error: 'Too Many Requests' });
    expect(blocked.cookies.find((c) => c.name === 'storalex_sid')).toBeUndefined();
  });

  it('login: a blocked client stays blocked even with the right password; another client is not affected', async () => {
    app = (await makeApp()).app;
    for (let i = 0; i < 10; i++) await badLogin(app, '203.0.113.7');
    const good = { username: TEST_USER, password: 'pw-12345678' };
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.7',
      payload: good,
    });
    expect(blocked.statusCode).toBe(429);
    const other = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.9',
      payload: good,
    });
    expect(other.statusCode).toBe(200);
    expect(other.headers['x-ratelimit-remaining']).toBe('9');
  });

  it('login: the limit is its own counter, other routes of the same client still answer', async () => {
    app = (await makeApp()).app;
    const cookie = await loginCookie(app); // attempt 1 of 10
    for (let i = 0; i < 9; i++) await badLogin(app);
    expect((await badLogin(app)).statusCode).toBe(429);
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.headers['x-ratelimit-limit']).toBe('300');
  });

  it('first-run setup: 10 attempts per 15 minutes, then 429', async () => {
    app = (await makeApp()).app; // a user exists, so every setup attempt answers 403
    const setup = () =>
      app!.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'someone', password: 'pw-12345678' },
      });
    for (let i = 1; i <= 10; i++) {
      const res = await setup();
      expect(res.statusCode, `attempt ${i}`).toBe(403);
      expect(res.headers['x-ratelimit-limit']).toBe('10');
    }
    expect((await setup()).statusCode).toBe(429);
  });

  it('code resolve: 120 per minute, then 429', async () => {
    app = (await makeApp()).app;
    const cookie = await loginCookie(app);
    const resolve = () => app!.inject({ method: 'GET', url: '/api/resolve/NOPE-0000', headers: { cookie } });
    const first = await resolve();
    expect(first.statusCode).not.toBe(429);
    expect(first.headers['x-ratelimit-limit']).toBe('120');
    expect(first.headers['x-ratelimit-remaining']).toBe('119');
    for (let i = 2; i <= 120; i++) {
      const res = await resolve();
      expect(res.statusCode, `request ${i}`).toBe(first.statusCode);
    }
    const blocked = await resolve();
    expect(blocked.statusCode).toBe(429);
    const retryAfter = Number(blocked.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(50);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it('every other route: 300 per minute per client, health check included, then 429', async () => {
    app = (await makeApp()).app;
    const first = await app.inject({ method: 'GET', url: '/api/setup-needed' });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-ratelimit-limit']).toBe('300');
    expect(first.headers['x-ratelimit-remaining']).toBe('299');
    for (let i = 2; i <= 300; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/setup-needed' });
      expect(res.statusCode, `request ${i}`).toBe(200);
    }
    const blocked = await app.inject({ method: 'GET', url: '/api/setup-needed' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['x-ratelimit-remaining']).toBe('0');
    // the health check is behind the same counter
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(429);
    // a request without a session is refused by the auth gate before the limiter answers
    const gated = await app.inject({ method: 'GET', url: '/api/items' });
    expect(gated.statusCode).toBe(401);
    // another client is counted separately
    const other = await app.inject({ method: 'GET', url: '/api/setup-needed', remoteAddress: '198.51.100.9' });
    expect(other.statusCode).toBe(200);
  });
});
