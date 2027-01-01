import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import express from 'express';
import { securityHeaders } from '../server/security-headers.js';

test('pages cannot be framed and only listed scripts run', async () => {
  const app = express().use(securityHeaders({ authDomain: 'proj.firebaseapp.com' }));
  app.get('/', (_req, res) => res.send('ok'));
  const server = await new Promise((ok) => {
    const s = app.listen(0, '127.0.0.1', () => ok(s));
  });
  try {
    const { headers } = await fetch(`http://127.0.0.1:${server.address().port}/`);
    const csp = headers.get('content-security-policy');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /frame-src [^;]*https:\/\/proj\.firebaseapp\.com/);
    assert.doesNotMatch(csp.match(/script-src [^;]*/)[0], /unsafe/);
    assert.equal(headers.get('x-frame-options'), 'DENY');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
  } finally {
    server.close();
  }
});

test('pages have no inline scripts or handlers, which the policy would block', () => {
  const pages = readdirSync('.').filter((f) => f.endsWith('.html'));
  const sources = readdirSync('src').filter((f) => f.endsWith('.js')).map((f) => `src/${f}`);
  for (const file of [...pages, ...sources]) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /<script(?![^>]*\bsrc=)/, file);
    assert.doesNotMatch(text, /<[a-z][^>]*\son[a-z]+=["']/i, file);
  }
});
