import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';

import scannerPaths from '../src/middleware/scannerPaths';
import { isScannerPath } from '../src/util/scannerPaths';
import { ROOT_ICON_FILES } from '../src/util/rootIcons';

const UI = path.resolve(__dirname, '../../ui');
const UI_PUBLIC = path.join(UI, 'public');
const ID = '2f1c8f6e-0000-4a1b-9c3d-1a2b3c4d5e6f';

describe('isScannerPath', () => {
  it('claims the probes seen in production', () => {
    for (const p of [
      '/.env',
      '/.env.backup',
      '/.env~',
      '/backend/.env',
      '/.git/config',
      '/.git/HEAD',
      '/.aws/credentials',
      '/.vscode/sftp.json',
      '/.well-known.php',
      '/.well-knownold/',
      '/.well-known/index.php',
      '/wp-login.php',
      '/wp-admin/index.php',
      '/wp-admin/css/',
      '/wp-content/uploads/',
      '/blog/wp-includes/js/json2.js',
      '/wordpress',
      '/wp',
      '/admin.php',
      '/index.php/x',
      '/config.php.bak',
      '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php',
      '/owa/auth/logon.aspx',
      '/Bin/ScreenConnect.ClientSetup.msi',
      '/backup.zip',
      '/dump.sql',
      '/site.tar.gz',
      '/docker-compose.yml',
      '/web.config',
      '/app/logs/prod.log',
      '/sendgrid.env',
      '/actuator/env',
      '/cgi-bin/',
      '/_profiler/phpinfo',
    ]) {
      expect(isScannerPath(p), p).toBe(true);
    }
  });

  it('sees through case, encoding and slash tricks', () => {
    for (const p of [
      '/WP-LOGIN.PHP',
      '/.GIT/config',
      '/RDWeb',
      '/%2eenv',
      '/%2Egit%2Fconfig',
      '/wp-login%2ephp',
      '//.env',
      '//wp-admin//index.php',
      '//actuator//env',
      '/..%2f..%2fetc/passwd',
      '/..%5c..%5cwindows',
      // Malformed escape: matched as sent rather than throwing.
      '/%zz/.env',
    ]) {
      expect(isScannerPath(p), p).toBe(true);
    }
    expect(isScannerPath('/%zz')).toBe(false);
  });

  it('leaves every UI route alone', () => {
    const routes = [
      ...fs
        .readFileSync(path.join(UI, 'src/App.tsx'), 'utf8')
        .matchAll(/<Route\b[^>]*?\bpath="([^"]+)"/g),
    ].map((m) => '/' + m[1].replace(/^\//, '').replace(/:\w+/g, ID));
    // Guards the regex above: an empty list would pass the loop below.
    expect(routes).toContain('/leaderboard');
    expect(routes).toContain(`/app/${ID}`);
    for (const p of routes) expect(isScannerPath(p), p).toBe(false);
  });

  it('leaves every static file alone', () => {
    const files = (
      fs.readdirSync(UI_PUBLIC, { recursive: true }) as string[]
    ).map((f) => '/' + f.split(path.sep).join('/'));
    expect(files).toContain('/robots.txt');
    expect(files).toContain('/docs/ts/robocode.d.ts');
    for (const p of [
      ...files,
      ...Object.keys(ROOT_ICON_FILES),
      '/assets/index-DjTJXfoE.js',
      '/assets/index-B7wh5nsz.css',
      '/index.html',
      '/sitemap.xml',
    ]) {
      expect(isScannerPath(p), p).toBe(false);
    }
  });

  it('leaves blog posts, the API, OAuth and /.well-known alone', () => {
    const posts = JSON.parse(
      fs.readFileSync(path.join(UI_PUBLIC, 'blog-index.json'), 'utf8')
    ) as { slug: string }[];
    expect(posts.length).toBeGreaterThan(0);
    for (const p of [
      ...posts.map(({ slug }) => `/blog/${slug}`),
      '/health',
      '/samples/marksman',
      '/api/mcp',
      '/API/mcp',
      `/api/mcp/arenas/${ID}/logs`,
      '/api/session',
      '/api/ask',
      '/api/oauth/authorize',
      '/api/admin/overview',
      `/api/user/${ID}/app/${ID}/source`,
      `/api/user/${ID}/arena/bot-count`,
      `/api/arena/${ID}/match-status`,
      `/api/public/app/${ID}`,
      '/authorize',
      '/token',
      '/register',
      '/revoke',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/api/mcp',
      '/.well-known/openid-configuration',
      '/.well-known/acme-challenge/some-token',
    ]) {
      expect(isScannerPath(p), p).toBe(false);
    }
  });

  it('leaves unknown pages and ordinary missing assets to the SPA fallback', () => {
    for (const p of [
      '/definitely-not-a-page',
      '/login',
      '/config',
      '/blog/my-wp-migration',
      '/wpm',
      '/assets/gone-abc123.js',
      '/config.json',
    ]) {
      expect(isScannerPath(p), p).toBe(false);
    }
  });

  it('stays fast on a hostile path', () => {
    // Node caps the request line and headers at 16 KB.
    const start = performance.now();
    for (const unit of ['/', '.', '/.', '.php', '~', '/wp-', '%2e', '\\']) {
      isScannerPath('/' + unit.repeat(16384 / unit.length) + '!');
    }
    expect(performance.now() - start).toBeLessThan(250);
  });
});

describe('scannerPaths middleware', () => {
  const app = express();
  app.use(scannerPaths);
  app.use((_req, res) => res.status(200).send('<html>shell</html>'));

  it('answers every method with a bare 404', async () => {
    for (const method of [
      'get',
      'post',
      'put',
      'patch',
      'delete',
      'options',
    ] as const) {
      const res = await request(app)[method]('/wp-login.php');
      expect(res.status, method).toBe(404);
      expect(res.headers['content-type'], method).toMatch(/^text\/plain/);
      expect(res.text, method).toBe('Not found');
    }
    expect((await request(app).head('/.env')).status).toBe(404);
  });

  it('judges the path only, never the query string', async () => {
    expect((await request(app).get('/.env?x=1')).status).toBe(404);
    expect((await request(app).get('/learn?next=/.env')).status).toBe(200);
  });

  it('passes everything else through', async () => {
    for (const p of [
      '/',
      '/leaderboard',
      '/.well-known/oauth-authorization-server',
    ]) {
      expect((await request(app).get(p)).status, p).toBe(200);
    }
  });
});
