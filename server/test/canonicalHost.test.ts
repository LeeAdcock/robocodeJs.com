import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';

import {
  canonicalHost,
  canonicalHostEnabled,
} from '../src/middleware/canonicalHost';

const makeApp = () => {
  const app = express();
  app.use(canonicalHost('https://robocodejs.com'));
  app.use((_req, res) => res.status(200).send('served'));
  return app;
};

describe('canonicalHost', () => {
  it('serves the canonical host untouched, with or without a port or case change', async () => {
    for (const host of [
      'robocodejs.com',
      'RoboCodeJs.com',
      'robocodejs.com:443',
    ]) {
      const res = await request(makeApp()).get('/learn').set('Host', host);
      expect(res.status, host).toBe(200);
    }
  });

  it('301s a GET on a foreign domain to the same path and query on the canonical origin', async () => {
    const res = await request(makeApp())
      .get('/watch/abc?x=1')
      .set('Host', 'cauldydesigns.com');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('https://robocodejs.com/watch/abc?x=1');
  });

  it('redirects www. and raw IP hosts too', async () => {
    for (const host of ['www.robocodejs.com', '44.222.55.214', '[::1]:8080']) {
      const res = await request(makeApp()).get('/').set('Host', host);
      expect(res.status, host).toBe(301);
      expect(res.headers.location).toBe('https://robocodejs.com/');
    }
  });

  it('308s non-GET methods so the method and body survive', async () => {
    const res = await request(makeApp())
      .post('/API/mcp')
      .set('Host', 'thecaldwells.me')
      .send({});
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe('https://robocodejs.com/API/mcp');
  });

  it('never redirects /health — the load balancer checks instances by private IP', async () => {
    const res = await request(makeApp())
      .get('/health')
      .set('Host', '172.31.44.207');
    expect(res.status).toBe(200);
  });
});

describe('canonicalHostEnabled', () => {
  it('is on in production only, with an explicit opt-out', () => {
    expect(canonicalHostEnabled({ NODE_ENV: 'production' })).toBe(true);
    expect(
      canonicalHostEnabled({
        NODE_ENV: 'production',
        CANONICAL_HOST_REDIRECT: 'false',
      })
    ).toBe(false);
    expect(canonicalHostEnabled({ NODE_ENV: 'test' })).toBe(false);
    expect(canonicalHostEnabled({})).toBe(false);
  });
});
