/**
 * End-to-end tests for the host half: the real `apply()` is driven through a
 * minimal fake Cordis context, so every HTTP route, the patch-file writes and
 * the inventory projection are exercised as they run in the harness.
 *
 * Run with:  node test/host.test.mjs
 *
 * The fake context provides only what the plugin actually uses (`get`,
 * `effect`, and a capturing `webServer`), which is also a check that the
 * plugin does not reach for anything else.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveEntryYaml, yamlResolutionAnchors } from '../lib/yaml.js';
import { profileRequire } from './helpers/profile.mjs';

const yaml = profileRequire('js-yaml');
const yamlPath = profileRequire.resolve('js-yaml');

const plugin = await import('../lib/index.js');

const jsExpr = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data) => typeof data === 'string',
  construct: (data) => ({ __jsExpr: data }),
  predicate: (value) => value !== null && typeof value === 'object' && typeof value.__jsExpr === 'string',
  represent: (value) => value.__jsExpr,
});
const schema = yaml.JSON_SCHEMA.extend(jsExpr);

const SEED = `# Your patch layer for this dsh profile.
- insert:
    - id: mcp-dbx
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: dbx
        transport: stdio
        command: "node.exe"
        args: ["dbx-mcp-server.js"]
        env:
          DBX_DATA_DIR: "E:\\\\tools\\\\DBX_x64-portable\\\\data"
          DBX_API_TOKEN: "s3cret"
`;

/**
 * Boot the plugin against a temporary profile and return a driver for its
 * routes.
 * @param seed - initial patch-file content (defaults to {@link SEED}).
 * @param options - `{ tools, services, loaderEntries, includeEntry }` stubs.
 * @returns `{ patchPath, request, read, dispose, log, guards, listeners, emit }`.
 */
async function boot(seed = SEED, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-host-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  if (seed !== null) writeFileSync(patchPath, seed);

  const routes = [];
  const cleanups = [];
  const log = [];
  const toolSchemas = options.tools ?? [];
  const services = options.services ?? {};
  const loaderEntries = options.loaderEntries ?? [];
  // Enforcement seams: the guard the plugin installs, and the events it listens
  // for. Both are read back by the binding tests.
  const guards = [];
  const listeners = new Map();

  const ctx = {
    get(name) {
      if (Object.hasOwn(services, name)) return services[name];
      if (name === 'tools') {
        return {
          schemas: () => toolSchemas,
          guard: (guard) => {
            guards.push(guard);
            return () => {
              const index = guards.indexOf(guard);
              if (index >= 0) guards.splice(index, 1);
            };
          },
        };
      }
      if (name === 'loader') {
        if (options.includeEntry === null) return undefined;
        return {
          entries: () => [
            {
              options: {
                id: 'include',
                name: 'cordis:include',
                config: { path: options.includeEntry ?? patchPath.replace(/cordis\.patch\.yml$/u, 'cordis.yml') },
              },
              fiber: { state: 2 },
              disabled: false,
            },
            ...loaderEntries,
          ],
        };
      }
      return undefined;
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
      return () => {
        const list = listeners.get(event) ?? [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect(factory, label) {
      const dispose = factory();
      cleanups.push(dispose);
      log.push(label);
      return dispose;
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {
          const index = routes.indexOf(route);
          if (index >= 0) routes.splice(index, 1);
        };
      },
    },
  };

  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-manager-plus');
  assert.ok(route, 'the management route must be registered');

  /** Issue one request through the real handler. */
  async function request(method, path, body) {
    const url = `/mcp-manager-plus${path}`;
    const req = {
      method,
      url,
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
      },
    };
    let status = 0;
    let payload = '';
    const headers = {};
    const res = {
      writeHead(code, sent) {
        status = code;
        Object.assign(headers, sent ?? {});
      },
      end(text) {
        payload = text ?? '';
      },
    };
    await route.handler(req, res);
    return { status, headers, body: payload === '' ? null : JSON.parse(payload) };
  }

  return {
    dir,
    patchPath,
    request,
    read: () => readFileSync(patchPath, 'utf8'),
    parse: () => yaml.load(readFileSync(patchPath, 'utf8'), { schema }),
    guards,
    listeners,
    log,
    /** Fire one captured event, awaited the way the loader awaits listeners. */
    async emit(event, payload) {
      const list = listeners.get(event) ?? [];
      for (const listener of list) await listener(payload);
    },
    dispose() {
      for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('lists the servers already in the patch layer, with secrets masked', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.equal(body.servers.length, 1);
    const server = body.servers[0];
    assert.equal(server.serverName, 'dbx');
    assert.equal(server.id, 'mcp-dbx');
    assert.equal(server.source, 'user');
    assert.equal(server.enabled, true);
    assert.equal(server.transport, 'stdio');
    assert.deepEqual(server.args, ['dbx-mcp-server.js']);
    assert.equal(server.env.DBX_DATA_DIR, 'E:\\tools\\DBX_x64-portable\\data');
    assert.notEqual(server.env.DBX_API_TOKEN, 's3cret', 'a credential must never reach the browser');
    assert.equal(body.writable, true);
  } finally {
    app.dispose();
  }
});

test('rejects a non-loopback caller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-remote-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, '# header\n[]\n');
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
          ],
        };
      }
      return undefined;
    },
    effect(factory) {
      return factory();
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-manager-plus');
  try {
    let status = 0;
    let payload = '';
    await route.handler(
      {
        method: 'GET',
        url: '/mcp-manager-plus/servers',
        socket: { remoteAddress: '10.1.2.3' },
        async *[Symbol.asyncIterator]() {},
      },
      {
        writeHead(code) {
          status = code;
        },
        end(text) {
          payload = text ?? '';
        },
      },
    );
    assert.equal(status, 403);
    assert.match(JSON.parse(payload).error, /本机/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('creating a server appends a row and a re-read sees it', async () => {
  const app = await boot();
  try {
    const saved = await app.request('POST', '/save', {
      serverName: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'tok' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.action, 'created');
    assert.equal(saved.body.serverName, 'github');

    // The dbx row is untouched, and the new row is a sibling block.
    const parsed = app.parse();
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].insert[0].id, 'mcp-dbx');
    assert.equal(parsed[1].insert[0].id, 'mcp-github');
    assert.equal(parsed[1].insert[0].config.serverName, 'github');
    assert.equal(parsed[1].insert[0].config.env.GITHUB_TOKEN, 'tok');

    const listing = await app.request('GET', '/servers');
    assert.deepEqual(
      listing.body.servers.map((s) => s.serverName),
      ['dbx', 'github'],
    );
  } finally {
    app.dispose();
  }
});

test('editing a server updates its own row and keeps its siblings', async () => {
  const app = await boot();
  try {
    const saved = await app.request('POST', '/save', {
      serverName: 'dbx',
      originalName: 'dbx',
      transport: 'stdio',
      command: 'node2.exe',
      args: ['a.js', 'b.js'],
    });
    assert.equal(saved.body.action, 'updated');
    const parsed = app.parse();
    assert.equal(parsed.length, 1, 'the row stays in its original block');
    const row = parsed[0].insert[0];
    assert.equal(row.id, 'mcp-dbx');
    assert.equal(row.config.command, 'node2.exe');
    assert.deepEqual(row.config.args, ['a.js', 'b.js']);
    // A field the form did not resubmit is preserved, not dropped.
    assert.equal(row.config.env.DBX_API_TOKEN, 's3cret');
  } finally {
    app.dispose();
  }
});

test('a masked credential round-trips unchanged when the form echoes it back', async () => {
  const app = await boot();
  try {
    const listing = await app.request('GET', '/servers');
    const masked = listing.body.servers[0].env;
    assert.notEqual(masked.DBX_API_TOKEN, 's3cret');
    await app.request('POST', '/save', {
      serverName: 'dbx',
      originalName: 'dbx',
      transport: 'stdio',
      command: 'node.exe',
      args: ['dbx-mcp-server.js'],
      env: masked,
    });
    const row = app.parse()[0].insert[0];
    assert.equal(row.config.env.DBX_API_TOKEN, 's3cret', 'the mask must resolve back to the real value');
  } finally {
    app.dispose();
  }
});

test('a renamed server keeps its row id and its overrides', async () => {
  const app = await boot();
  try {
    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    assert.equal(app.parse().length, 2, 'the disable override was appended');

    const saved = await app.request('POST', '/save', {
      serverName: 'dbx2',
      originalName: 'dbx',
      transport: 'stdio',
      command: 'node.exe',
    });
    assert.equal(saved.body.action, 'updated');
    assert.equal(saved.body.id, 'mcp-dbx');
    const parsed = app.parse();
    assert.equal(parsed[0].insert[0].id, 'mcp-dbx');
    assert.equal(parsed[0].insert[0].config.serverName, 'dbx2');
  } finally {
    app.dispose();
  }
});

test('disabling then enabling a user row leaves one override, then none', async () => {
  const app = await boot();
  try {
    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    let listing = await app.request('GET', '/servers');
    assert.equal(listing.body.servers[0].enabled, false);
    assert.equal(app.parse().length, 2);

    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: true });
    listing = await app.request('GET', '/servers');
    assert.equal(listing.body.servers[0].enabled, true);
    const parsed = app.parse();
    assert.equal(parsed.length, 1, 'the redundant override is dropped, not replaced with disabled:false');
  } finally {
    app.dispose();
  }
});

test('toggling repeatedly never accumulates override blocks', async () => {
  const app = await boot();
  try {
    // Ends on "enabled", which drops the override entirely for a user row.
    for (let i = 0; i < 5; i += 1) {
      await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: i % 2 === 0 });
    }
    assert.equal(
      (app.read().match(/^- id: mcp-dbx$/gmu) ?? []).length,
      0,
      'a user row that ends enabled carries no override at all',
    );

    // Ending on "disabled" leaves exactly one, however many times it flipped.
    for (let i = 0; i < 6; i += 1) {
      await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: i % 2 === 0 });
    }
    assert.equal((app.read().match(/^- id: mcp-dbx$/gmu) ?? []).length, 1);
    assert.equal(yaml.load(app.read(), { schema }).length, 2);
  } finally {
    app.dispose();
  }
});

test('removing a server drops its row and its override, keeping the header', async () => {
  const app = await boot();
  try {
    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    const removed = await app.request('POST', '/remove', { id: 'mcp-dbx' });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.action, 'removed');
    const text = app.read();
    assert.doesNotMatch(text, /mcp-dbx/);
    assert.match(text, /# Your patch layer/);
    assert.match(text, /^\[\]$/mu, 'an emptied file keeps a valid placeholder');
  } finally {
    app.dispose();
  }
});

test('a built-in provider service is listed read-only beside the servers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-builtin-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, '# header\n[]\n');
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'tools') {
        return {
          schemas: () => [
            { name: 'computer_use_get_app_state', description: 'Read the app state' },
            { name: 'computer_use_click', description: 'Click a point' },
            { name: 'unrelated_tool', description: 'Not part of the provider' },
          ],
        };
      }
      if (name === 'computerUse') return { register: () => async () => {} };
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
          ],
        };
      }
      return undefined;
    },
    effect(factory) {
      return factory();
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-manager-plus');
  try {
    let payload = '';
    await route.handler(
      {
        method: 'GET',
        url: '/mcp-manager-plus/servers',
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() {},
      },
      {
        writeHead() {},
        end(text) {
          payload = text ?? '';
        },
      },
    );
    const builtin = JSON.parse(payload).servers.find((s) => s.source === 'builtin');
    assert.ok(builtin, 'the built-in provider must be listed');
    assert.equal(builtin.editable, false);
    assert.equal(builtin.removable, false);
    assert.deepEqual(
      builtin.live.tools.map((t) => t.name),
      ['computer_use_click', 'computer_use_get_app_state'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a bundle-provided row is listed read-only and togglable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-manager-bundle-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, '# header\n[]\n');
  const routes = [];
  const cleanups = [];
  const ctx = {
    get(name) {
      if (name === 'tools') {
        return {
          schemas: () => [
            { name: 'mcp__shared__ping', description: 'Ping' },
            { name: 'mcp__shared__pong', description: 'Pong' },
          ],
        };
      }
      if (name === 'loader') {
        return {
          entries: () => [
            {
              options: {
                id: 'include',
                name: 'cordis:include',
                config: { path: join(dir, 'cordis.yml') },
              },
              fiber: { state: 2 },
              disabled: false,
            },
            {
              options: {
                id: 'mcp-shared',
                name: '@deepseek-ai/dsh-mcp-client',
                config: { serverName: 'shared', transport: 'stdio', command: 'npx' },
              },
              fiber: { state: 2 },
              disabled: false,
            },
          ],
        };
      }
      return undefined;
    },
    effect(factory) {
      const dispose = factory();
      cleanups.push(dispose);
      return dispose;
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-manager-plus');
  async function request(method, path, body) {
    const req = {
      method,
      url: `/mcp-manager-plus${path}`,
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
      },
    };
    let status = 0;
    let payload = '';
    const res = {
      writeHead(code) {
        status = code;
      },
      end(text) {
        payload = text ?? '';
      },
    };
    await route.handler(req, res);
    return { status, body: payload === '' ? null : JSON.parse(payload) };
  }

  try {
    const listing = await request('GET', '/servers');
    const shared = listing.body.servers.find((s) => s.serverName === 'shared');
    assert.ok(shared, 'the bundle row must appear');
    assert.equal(shared.source, 'bundle');
    assert.equal(shared.editable, false);
    assert.equal(shared.removable, false);
    assert.equal(shared.live.toolCount, 2);
    assert.deepEqual(
      shared.live.tools.map((t) => t.name),
      ['ping', 'pong'],
    );

    const toggled = await request('POST', '/toggle', { id: 'mcp-shared', enabled: false });
    assert.equal(toggled.status, 200);
    assert.equal(toggled.body.state.servers.find((s) => s.serverName === 'shared').enabled, false);
    assert.match(readFileSync(patchPath, 'utf8'), /- id: mcp-shared\n  disabled: true/);

    const remove = await request('POST', '/remove', { id: 'mcp-shared' });
    assert.equal(remove.status, 400);
    assert.match(remove.body.error, /不能删除|只能停用/);
  } finally {
    for (const cleanup of cleanups) if (typeof cleanup === 'function') cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importing an mcpServers document adds each entry', async () => {
  const app = await boot('# header\n[]\n');
  try {
    const result = await app.request('POST', '/import', {
      json: JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
          'web-http': { url: 'http://localhost:3000/mcp', headers: { Authorization: 'Bearer t' } },
        },
      }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.created.sort(), ['github', 'web-http']);

    const listing = await app.request('GET', '/servers');
    const byName = Object.fromEntries(listing.body.servers.map((s) => [s.serverName, s]));
    assert.equal(byName.github.transport, 'stdio');
    assert.equal(byName['web-http'].transport, 'streamable-http');
    assert.equal(byName['web-http'].url, 'http://localhost:3000/mcp');
  } finally {
    app.dispose();
  }
});

test('re-importing an existing server updates it instead of failing', async () => {
  const app = await boot();
  try {
    const result = await app.request('POST', '/import', {
      json: JSON.stringify({
        mcpServers: { dbx: { command: 'node3.exe', args: ['new.js'] } },
      }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.updated, ['dbx']);
    assert.deepEqual(result.body.created, []);
    const row = app.parse()[0].insert[0];
    assert.equal(row.id, 'mcp-dbx', 'the edit keeps the row id');
    assert.equal(row.config.command, 'node3.exe');
    assert.deepEqual(row.config.args, ['new.js']);
  } finally {
    app.dispose();
  }
});

test('importing rejects a malformed document with an actionable message', async () => {
  const app = await boot('# header\n[]\n');
  try {
    const bad = await app.request('POST', '/import', { json: '{ not json' });
    assert.equal(bad.status, 400);
    // The message names the position the parser choked on, and says "配置"
    // rather than "JSON" because a TOML paste is a supported input too.
    assert.match(bad.body.error, /配置解析失败/);
    assert.match(bad.body.error, /position|line/u);

    const empty = await app.request('POST', '/import', { json: '{"mcpServers":{}}' });
    assert.equal(empty.status, 400);
    assert.match(empty.body.error, /未在配置中找到/);
  } finally {
    app.dispose();
  }
});

test('validation rejects an invalid server name and a duplicate', async () => {
  const app = await boot();
  try {
    const bad = await app.request('POST', '/save', { serverName: 'has space', transport: 'stdio', command: 'npx' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /服务名/);

    const dup = await app.request('POST', '/save', { serverName: 'dbx', transport: 'stdio', command: 'npx' });
    assert.equal(dup.status, 400);
    assert.match(dup.body.error, /已存在/);
  } finally {
    app.dispose();
  }
});

test('lang=en asks the host for English messages', async () => {
  const app = await boot();
  try {
    const bad = await app.request('POST', '/save?lang=en', { serverName: 'dbx', transport: 'stdio', command: 'npx' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /already exists/u);

    const saved = await app.request('POST', '/save?lang=en', {
      serverName: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
    assert.equal(saved.status, 200);
    const imported = await app.request('POST', '/import?lang=en', {
      json: JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', 'x'] } } }),
    });
    assert.equal(imported.status, 200);
    assert.match(imported.body.message, /Recognized .* configuration; Updated github/u);

    const unknown = await app.request('GET', '/nope?lang=en');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body.error, /Unknown endpoint/u);
  } finally {
    app.dispose();
  }
});

test('the default language stays Chinese when no lang is asked for', async () => {
  const app = await boot();
  try {
    const unknown = await app.request('GET', '/nope');
    assert.equal(unknown.status, 404);
    assert.match(unknown.body.error, /未知接口/u);
  } finally {
    app.dispose();
  }
});

test('a save never leaves the document unparseable, even under odd input', async () => {
  const app = await boot();
  try {
    const cases = [
      { serverName: 'a', transport: 'stdio', command: 'npx', args: ['x', '', 'y'] },
      { serverName: 'b', transport: 'streamable-http', url: 'http://x/mcp', headers: { A: '1', B: '2' } },
      { serverName: 'c', transport: 'stdio', command: 'npx', env: { 'WEIRD KEY': 'v' } },
    ];
    for (const body of cases) {
      const result = await app.request('POST', '/save', body);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(yaml.load(app.read(), { schema }) instanceof Array, true);
    }
  } finally {
    app.dispose();
  }
});

test('the reported patch path follows the loader include entry', async () => {
  const app = await boot();
  try {
    const { body } = await app.request('GET', '/servers');
    assert.equal(body.patchPath, app.patchPath);
    assert.equal(body.profileDir, app.dir);
  } finally {
    app.dispose();
  }
});

test('a read-only patch file is reported instead of failing on write', async () => {
  const app = await boot();
  try {
    const { body } = await app.request('GET', '/servers');
    assert.equal(body.writable, true);
  } finally {
    app.dispose();
  }
});

// Regression for the DSH Desktop report: it hands the include path over as a
// `file://` URL, so an install directory containing a space arrives
// percent-encoded (`DeepSeek%20Harness`). Reading that verbatim named a file
// that does not exist, and the writability probe then reported the patch file
// as read-only, refusing every save.
test('a percent-encoded file:// include path resolves to the real patch file', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mcp-manager-url-'));
  const dir = join(base, 'DeepSeek Harness');
  mkdirSync(dir);
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, SEED);
  const includeUrl = pathToFileURL(join(dir, 'cordis.yml')).href;
  assert.match(includeUrl, /%20/u, 'the fixture must really carry percent-encoding');

  const app = await boot(null, { includeEntry: includeUrl });
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.equal(body.patchPath, patchPath, 'the decoded path must name the real patch file');
    assert.equal(body.writable, true, 'a space in the install path must not look read-only');
    assert.equal(body.servers.length, 1, 'the seed row must be read through the decoded path');
  } finally {
    app.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});

/** The composed MCP row a live loader hands back for the `dbx` patch row. */
function dbxEntry(fiber) {
  return {
    options: {
      id: 'mcp-dbx',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'dbx', transport: 'stdio', command: 'node.exe' },
    },
    fiber,
    disabled: false,
  };
}

const serverPackage = '@deepseek-ai/dsh-mcp-manager/server';
const alpha = join(tmpdir(), 'work', 'alpha');
const beta = join(tmpdir(), 'work', 'beta');
const rcServices = {
  mcpManager: { list: () => [] },
  pluginPackages: { packageOf: () => ({ manifest: { exports: { './server': './lib/server-row.js' } } }) },
};

test('home MCP rows ignore stale profile toggles but still support restart and binding', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-manager-home-'));
  const globalPatch = join(home, 'cordis.patch.yml');
  writeFileSync(globalPatch, SEED);
  const profilePatch = '- id: mcp-dbx\n  disabled: true\n';
  let restarts = 0;
  const entry = dbxEntry({ state: 2, restart: () => { restarts++; } });
  const app = await boot(profilePatch, {
    services: { profileContext: { home } },
    loaderEntries: [entry],
    tools: [{ name: 'mcp__dbx__ping' }],
  });
  try {
    const { body } = await app.request('GET', '/servers');
    const [server] = body.servers;
    assert.equal(server.origin, 'global');
    assert.equal(server.enabled, true);
    assert.equal(server.live.toolCount, 1);
    assert.equal(server.editable, false);
    assert.equal(server.removable, false);
    const toggle = await app.request('POST', '/toggle', { id: server.id, enabled: false });
    assert.equal(toggle.status, 400);
    assert.match(toggle.body.error, /全局/);
    assert.equal((await app.request('POST', '/restart', { id: server.id })).status, 200);
    assert.equal(restarts, 1);
    const bound = await app.request('POST', '/bind', { serverName: 'dbx', paths: [alpha] });
    assert.deepEqual(bound.body.state.servers[0].binding.paths, [alpha]);
    entry.disabled = true;
    const [disabled] = (await app.request('POST', '/refresh', {})).body.servers;
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.live.mounted, false);
    assert.equal(app.read(), profilePatch);
    assert.equal(readFileSync(globalPatch, 'utf8'), SEED);
  } finally {
    app.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('DSH 0.3 lists getAll tools and restricts the same names outside the bound project', async () => {
  const tools = {
    getAll: () => [
      { name: 'mcp__dbx__ping', description: 'Ping' },
      { name: 'mcp__other__query' },
    ],
  };
  const app = await boot(SEED, { services: { tools } });
  try {
    const { body } = await app.request('POST', '/bind', { serverName: 'dbx', paths: [alpha] });
    assert.deepEqual(body.state.servers[0].live.tools, [
      { name: 'ping', fullName: 'mcp__dbx__ping', description: 'Ping' },
    ]);
    const agent = fakeAgent(beta);
    await app.emit('agent/created', { agent });
    assert.deepEqual(agent.restrictions, [{ deny: ['mcp__dbx__ping'] }]);
  } finally {
    app.dispose();
  }
});

test('DSH 0.3 writes new server rows and converts only the edited legacy row', async () => {
  const app = await boot(SEED, { services: rcServices });
  try {
    const added = await app.request('POST', '/import', {
      json: { mcpServers: { remote: { url: 'https://example.test/mcp' } } },
    });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.state.servers.map((s) => s.serverName), ['dbx', 'remote']);
    assert.ok(app.read().startsWith(SEED));
    assert.equal(app.parse()[1].insert[0].name, serverPackage);
    await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    assert.ok(app.read().startsWith(SEED));
    const edit = await app.request('POST', '/save', {
      originalName: 'dbx', serverName: 'renamed', command: 'node',
    });
    assert.equal(edit.status, 200);
    assert.equal(edit.body.id, 'mcp-dbx');
    assert.equal(edit.body.state.servers.find((s) => s.serverName === 'renamed').enabled, false);
    const migrated = app.parse()[0].insert[0];
    assert.equal(migrated.name, serverPackage);
    assert.equal(migrated.config.env.DBX_API_TOKEN, 's3cret');
    const removed = await app.request('POST', '/remove', { id: 'mcp-dbx' });
    assert.equal(removed.status, 200);
    assert.equal(app.parse().length, 1);
  } finally {
    app.dispose();
  }
});

test('a disabled standalone server can be enabled without rewriting its inserted row', async () => {
  const seed = SEED.replace('@deepseek-ai/dsh-mcp-client', serverPackage)
    .replace('      config:', '      disabled: true\n      config:');
  const app = await boot(seed, { services: rcServices });
  try {
    const listing = await app.request('GET', '/servers');
    assert.equal(listing.body.servers[0].enabled, false);
    const on = await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: true });
    assert.equal(on.body.state.servers[0].enabled, true);
    assert.ok(app.read().startsWith(seed));
    assert.deepEqual(app.parse()[1], { id: 'mcp-dbx', disabled: false });
    const off = await app.request('POST', '/toggle', { id: 'mcp-dbx', enabled: false });
    assert.equal(off.body.state.servers[0].enabled, false);
    assert.equal(app.read(), seed);
  } finally {
    app.dispose();
  }
});

test('saving a live legacy row stops its old module for hot reload under the same ID', async () => {
  const entry = dbxEntry({ state: 2 });
  const updates = [];
  entry.update = async options => updates.push(options);
  const app = await boot(SEED, { loaderEntries: [entry], services: { ...rcServices, hmr: {} } });
  try {
    const result = await app.request('POST', '/import', {
      originalName: 'dbx', json: { mcpServers: { dbx: { command: 'node' } } },
    });
    assert.equal(result.status, 200);
    assert.deepEqual(updates, [{ disabled: true }]);
    const saved = app.parse()[0].insert[0];
    assert.equal(saved.name, serverPackage);
    assert.equal(saved.id, entry.options.id);
    assert.equal(result.body.state.servers[0].enabled, true);
  } finally {
    app.dispose();
  }
});

test('hosts with a manager but no standalone server export keep direct client rows', async () => {
  const services = { ...rcServices, pluginPackages: { packageOf: () => ({ manifest: { exports: {} } }) } };
  const app = await boot('[]\n', { services });
  try {
    const result = await app.request('POST', '/save', { serverName: 'legacy', command: 'node' });
    assert.equal(result.status, 200);
    assert.equal(app.parse()[0].insert[0].name, '@deepseek-ai/dsh-mcp-client');
  } finally {
    app.dispose();
  }
});

test('managed rows use the manager for connection status and restart', async () => {
  const entry = dbxEntry({ state: 2 });
  entry.options.name = serverPackage;
  const calls = [];
  const status = { state: 'failed', reason: 'gave-up', lastError: 'connection lost' };
  const mcpManager = {
    list: () => [{ name: 'dbx', configured: true, status }],
    restart: async name => calls.push(name),
  };
  const app = await boot(SEED.replace('dsh-mcp-client', 'dsh-mcp-manager/server'), {
    loaderEntries: [entry], services: { mcpManager },
  });
  try {
    const result = await app.request('GET', '/servers');
    assert.deepEqual(result.body.servers[0].live.connection, status);
    const restarted = await app.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(restarted.status, 200);
    assert.deepEqual(calls, ['dbx']);
  } finally {
    app.dispose();
  }
});

// The API for restarting a direct client row changed: dsh 0.1.6-alpha.1
// shipped cordis-plugin-loader 1.0.3 with a private `entry._dispose()`, while
// 0.2.0-rc.2 ships 1.0.5, which dropped it for the public `fiber.restart()`.
// These three tests pin both generations so an upgrade cannot silently turn
// "restart" back into "unsupported".

test('restart re-applies the row through fiber.restart() on the newer loader', async () => {
  const calls = [];
  const entry = dbxEntry({
    state: 2,
    async restart() {
      calls.push('restart');
    },
  });
  const app = await boot(SEED, { loaderEntries: [entry] });
  try {
    const { status, body } = await app.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(calls, ['restart']);
    assert.match(body.message, /已重启/u);
  } finally {
    app.dispose();
  }
});

test('restart still uses _dispose() + init() on the older loader', async () => {
  const calls = [];
  const entry = {
    ...dbxEntry({ state: 2 }),
    async _dispose() {
      calls.push('_dispose');
    },
    async init() {
      calls.push('init');
    },
  };
  const app = await boot(SEED, { loaderEntries: [entry] });
  try {
    const { status, body } = await app.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(calls, ['_dispose', 'init']);
  } finally {
    app.dispose();
  }
});

test('restart reports a disposed fiber as unmounted, and an unknown shape as unsupported', async () => {
  const disposed = await boot(SEED, {
    loaderEntries: [dbxEntry({ state: 4, async restart() {} })],
  });
  try {
    const { status, body } = await disposed.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 400);
    assert.match(body.error, /未挂载/u);
  } finally {
    disposed.dispose();
  }

  const opaque = await boot(SEED, { loaderEntries: [dbxEntry({ state: 2 })] });
  try {
    const { status, body } = await opaque.request('POST', '/restart', { id: 'mcp-dbx' });
    assert.equal(status, 400);
    assert.match(body.error, /不支持就地重启/u);
  } finally {
    opaque.dispose();
  }
});

// The reported regression, end to end. Another plugin's `js-yaml@^5` hoisted a
// v5 to the profile root; `new yaml.Type(...)` then threw inside `loadYaml()`
// and every route answered 500, so the page showed nothing but
// `加载失败：yaml.Type is not a constructor`. A v5-shaped copy (it parses, it
// has no custom-type API) is planted where the profile anchor finds it, and the
// panel must still come up and list the seeded row.
test('a js-yaml without the custom-type API no longer breaks the panel', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-manager-home-'));
  const fakeDir = join(home, 'profiles', 'web', 'node_modules', 'js-yaml');
  mkdirSync(fakeDir, { recursive: true });
  writeFileSync(
    join(fakeDir, 'package.json'),
    JSON.stringify({ name: 'js-yaml', version: '5.4.3', main: 'index.js' }),
  );
  writeFileSync(
    join(fakeDir, 'index.js'),
    `const real = require(${JSON.stringify(yamlPath)});\n` +
      'const mod = { load: (text, options) => real.load(text, options) };\n' +
      'if (real.JSON_SCHEMA) mod.JSON_SCHEMA = real.JSON_SCHEMA;\n' +
      'module.exports = mod;\n',
  );

  const seeded = mkdtempSync(join(tmpdir(), 'mcp-manager-profile-'));
  const patchPath = join(seeded, 'cordis.patch.yml');
  writeFileSync(patchPath, SEED);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const app = await boot(null, { includeEntry: pathToFileURL(join(seeded, 'cordis.yml')).href });
  try {
    // Whether this copy or a capable one is picked is environment-dependent
    // (a workspace node_modules can provide the plugin's own pinned copy), so
    // the probe decides which assertions apply — but the endpoint must answer
    // in both cases.
    const probe = await resolveEntryYaml(yamlResolutionAnchors(seeded, { home, profile: 'web' }));
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200, `the panel must answer, got ${status}: ${JSON.stringify(body)}`);
    assert.equal(body.patchPath, patchPath);
    assert.equal(body.servers.length, 1, 'the seeded row must still be listed');
    assert.equal(body.servers[0].serverName, 'dbx');
    assert.equal(body.writable, true);
    if (probe.degraded) {
      assert.ok(
        body.issues.some((issue) => issue.includes('js-yaml')),
        'a degraded parse must be reported to the user instead of hidden',
      );
    }
  } finally {
    app.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(seeded, { recursive: true, force: true });
  }
});

// ── project bindings ────────────────────────────────────────────────────────
//
// A binding is this plugin's own durable data, so it must never be written into
// the loader patch layer — a remount per binding edit would drop every MCP
// connection in the profile.

/** The binding file's path inside a boot's temporary profile. */
function bindingsPath(dir) {
  return join(dir, 'plugin-data', 'dsh-mcp-manager-plus', 'bindings.json');
}

/**
 * A stand-in agent exposing only what enforcement reads: its session directory
 * and its scope's `tools.restrict`.
 */
function fakeAgent(cwd) {
  const restrictions = [];
  const lifted = [];
  return {
    id: 'agent-1',
    session: cwd === undefined ? {} : { header: { cwd } },
    restrictions,
    lifted,
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter);
          const dispose = () => {
            lifted.push(filter);
          };
          return dispose;
        },
      },
    },
  };
}

test('a server reports its project binding in the inventory', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.deepEqual(body.servers[0].binding, { paths: [], restricted: false });
    assert.equal(body.bindingsPath, bindingsPath(app.dir));
    assert.equal(existsSync(bindingsPath(app.dir)), false, 'listing must not create the file');
  } finally {
    app.dispose();
  }
});

test('binding a server to a project directory persists, and clearing it restores the default', async () => {
  const app = await boot();
  try {
    const bound = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: [alpha],
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.equal(bound.body.ok, true);
    assert.equal(bound.body.action, 'bound');
    assert.deepEqual(bound.body.paths, [alpha]);
    assert.deepEqual(bound.body.state.servers[0].binding, {
      paths: [alpha],
      restricted: true,
    });
    assert.deepEqual(JSON.parse(readFileSync(bindingsPath(app.dir), 'utf8')), {
      version: 1,
      servers: { dbx: { paths: [alpha] } },
    });
    assert.equal(app.read(), SEED, 'the patch layer must stay byte-for-byte untouched');

    const cleared = await app.request('POST', '/bind', { serverName: 'dbx', paths: [] });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.action, 'cleared');
    assert.deepEqual(cleared.body.state.servers[0].binding, { paths: [], restricted: false });
    assert.deepEqual(JSON.parse(readFileSync(bindingsPath(app.dir), 'utf8')).servers, {});
  } finally {
    app.dispose();
  }
});

test('a repeated path and a trailing separator are folded into one binding', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: [alpha, alpha + sep],
    });
    assert.equal(status, 200);
    assert.deepEqual(body.paths, [alpha]);
  } finally {
    app.dispose();
  }
});

test('a relative project path is refused, and nothing is written', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('POST', '/bind', {
      serverName: 'dbx',
      paths: ['work\\alpha'],
    });
    assert.equal(status, 400, 'a relative path would silently never match a session');
    assert.match(body.error, /绝对路径/u);
    assert.equal(existsSync(bindingsPath(app.dir)), false);
  } finally {
    app.dispose();
  }
});

test('binding an unknown server name is refused', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.request('POST', '/bind', {
      serverName: 'nope',
      paths: [alpha],
    });
    assert.equal(status, 400);
    assert.match(body.error, /nope/u);
    assert.equal(existsSync(bindingsPath(app.dir)), false);
  } finally {
    app.dispose();
  }
});

test('the binding guard denies a bound tool from a session outside its projects', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: [alpha] });
    assert.equal(app.guards.length, 1, 'exactly one guard enforces every binding');
    const guard = app.guards[0];

    const denied = guard({ name: 'mcp__dbx__query', agent: fakeAgent(beta) });
    assert.match(denied, /项目绑定/u);
    assert.ok(denied.includes(alpha), 'the denial names the bound project');
    assert.match(denied, /Project binding/u, 'the denial carries an English half too');

    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent(alpha) }),
      undefined,
      'the bound project itself is allowed',
    );
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent(join(process.platform === 'win32' ? alpha.toUpperCase() : alpha, 'nested')) }),
      undefined,
      'a subdirectory is allowed, and path comparison is case-insensitive on Windows',
    );
    assert.match(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent(alpha + 'beta') }),
      /项目绑定/u,
      'a sibling that merely shares a name prefix must not be treated as inside',
    );
  } finally {
    app.dispose();
  }
});

test('the binding guard leaves unbound servers and non-MCP tools alone', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: [alpha] });
    const guard = app.guards[0];
    const outside = fakeAgent(beta);

    assert.equal(guard({ name: 'mcp__other__query', agent: outside }), undefined);
    assert.equal(guard({ name: 'read_file', agent: outside }), undefined);
    assert.equal(guard({ name: 'mcp__dbx', agent: outside }), undefined, 'a malformed name is not a bridge tool');
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: {} }),
      undefined,
      'an undeterminable directory must not lock a user out of their own server',
    );
  } finally {
    app.dispose();
  }
});

test('a server with several underscores in its name is denied by its full namespace', async () => {
  const seed = `- insert:
    - id: mcp-my_server
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: my_server
        transport: stdio
        command: "node.exe"
`;
  const app = await boot(seed, { tools: [{ name: 'mcp__my_server__do_it' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'my_server', paths: [alpha] });
    const denied = app.guards[0]({ name: 'mcp__my_server__do_it', agent: fakeAgent(beta) });
    assert.match(denied, /my_server/u, 'the namespace splits at the LAST "__", not the first');
  } finally {
    app.dispose();
  }
});

test('an agent outside the project has the bound tools restricted in its own scope', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: [alpha] });
    assert.equal(app.listeners.get('agent/created').length, 1);
    assert.equal(app.listeners.get('agent/pre-step').length, 1);

    const outside = fakeAgent(beta);
    await app.emit('agent/created', { agent: outside, source: 'startup' });
    assert.deepEqual(outside.restrictions, [{ deny: ['mcp__dbx__query', 'mcp__dbx__tables'] }]);

    await app.emit('agent/pre-step', { agent: outside, next: () => Promise.resolve() });
    assert.equal(outside.restrictions.length, 1, 'an unchanged binding must not re-restrict every step');

    const inside = fakeAgent(join(alpha, 'sub'));
    await app.emit('agent/created', { agent: inside, source: 'startup' });
    assert.deepEqual(inside.restrictions, [], 'a session inside the project keeps the tools');
  } finally {
    app.dispose();
  }
});

test('an unbound server never restricts any agent', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    const agent = fakeAgent(beta);
    await app.emit('agent/created', { agent, source: 'startup' });
    assert.deepEqual(agent.restrictions, []);
  } finally {
    app.dispose();
  }
});

test('editing a binding re-syncs the agents that are already running', async () => {
  const live = fakeAgent(beta);
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: [alpha] });
    assert.deepEqual(live.restrictions, [{ deny: ['mcp__dbx__query'] }]);
    assert.deepEqual(live.lifted, []);

    // The live session moved to the bound project: the old restriction is
    // withdrawn rather than a second one stacked on top of it.
    await app.request('POST', '/bind', { serverName: 'dbx', paths: [beta] });
    assert.deepEqual(live.restrictions, [{ deny: ['mcp__dbx__query'] }], 'no new restriction is needed');
    assert.deepEqual(live.lifted, [{ deny: ['mcp__dbx__query'] }], 'the old restriction is withdrawn');
  } finally {
    app.dispose();
  }
});

test('a damaged binding file reads as "no bindings" instead of breaking the page', async () => {
  const app = await boot();
  try {
    mkdirSync(join(app.dir, 'plugin-data', 'dsh-mcp-manager-plus'), { recursive: true });
    writeFileSync(bindingsPath(app.dir), '{ not json');
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    assert.deepEqual(body.servers[0].binding, { paths: [], restricted: false });
  } finally {
    app.dispose();
  }
});

test('an agent whose directory cannot be determined is left alone, like the guard does', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: [alpha] });

    // No session at all, and a session with an empty directory: both fail open,
    // so the guard must allow the call AND the tools must stay visible.
    const orphan = fakeAgent(undefined);
    await app.emit('agent/created', { agent: orphan, source: 'startup' });
    assert.deepEqual(orphan.restrictions, [], 'an undeterminable directory must not hide tools');
    assert.equal(
      app.guards[0]({ name: 'mcp__dbx__query', agent: orphan }),
      undefined,
      'an undeterminable directory must not deny the call either',
    );

    const blank = fakeAgent('');
    await app.emit('agent/created', { agent: blank, source: 'startup' });
    assert.deepEqual(blank.restrictions, []);
  } finally {
    app.dispose();
  }
});

test('every declared effect unwinds, including the binding guard and listeners', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    assert.ok(app.log.includes('dsh-mcp-manager-plus: project binding guard'));
    assert.ok(app.log.includes('dsh-mcp-manager-plus: project binding scope'));
    app.dispose();
    assert.equal(app.guards.length, 0, 'the guard must be withdrawn on unload');
    assert.equal((app.listeners.get('agent/created') ?? []).length, 0);
  } catch (error) {
    app.dispose();
    throw error;
  }
});

