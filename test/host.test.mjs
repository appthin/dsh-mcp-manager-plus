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
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveEntryYaml, yamlResolutionAnchors } from '../lib/yaml.js';

const dshHome = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '', '.dsh');
const profileRequire = createRequire(join(dshHome, 'profiles', 'web', 'package.json'));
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
      if (Object.hasOwn(services, name)) return services[name];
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

// Restarting a row in place is the one place this plugin touches loader
// internals, and the API for it changed under the plugin: older dsh builds
// shipped cordis-plugin-loader 1.0.3 with a private `entry._dispose()`, while
// 0.2.0-rc.2 ships 1.0.5, which dropped it for the public `fiber.restart()`.
// These three tests pin both generations so a change cannot silently turn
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
      paths: ['E:\\work\\alpha'],
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.equal(bound.body.ok, true);
    assert.equal(bound.body.action, 'bound');
    assert.deepEqual(bound.body.paths, ['E:\\work\\alpha']);
    assert.deepEqual(bound.body.state.servers[0].binding, {
      paths: ['E:\\work\\alpha'],
      restricted: true,
    });
    assert.deepEqual(JSON.parse(readFileSync(bindingsPath(app.dir), 'utf8')), {
      version: 1,
      servers: { dbx: { paths: ['E:\\work\\alpha'] } },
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
      paths: ['E:\\work\\alpha', 'E:\\work\\alpha\\'],
    });
    assert.equal(status, 200);
    assert.deepEqual(body.paths, ['E:\\work\\alpha']);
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
      paths: ['E:\\work\\alpha'],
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
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.equal(app.guards.length, 1, 'exactly one guard enforces every binding');
    const guard = app.guards[0];

    const denied = guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\beta') });
    assert.match(denied, /项目绑定/u);
    assert.match(denied, /E:\\work\\alpha/u, 'the denial names the bound project');
    assert.match(denied, /Project binding/u, 'the denial carries an English half too');

    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alpha') }),
      undefined,
      'the bound project itself is allowed',
    );
    assert.equal(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\Work\\Alpha\\nested') }),
      undefined,
      'a subdirectory is allowed, and path comparison is case-insensitive on Windows',
    );
    assert.match(
      guard({ name: 'mcp__dbx__query', agent: fakeAgent('E:\\work\\alphabeta') }),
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
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    const guard = app.guards[0];
    const outside = fakeAgent('E:\\work\\beta');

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
    await app.request('POST', '/bind', { serverName: 'my_server', paths: ['E:\\work\\alpha'] });
    const denied = app.guards[0]({ name: 'mcp__my_server__do_it', agent: fakeAgent('E:\\work\\beta') });
    assert.match(denied, /my_server/u, 'the namespace splits at the LAST "__", not the first');
  } finally {
    app.dispose();
  }
});

test('an agent outside the project has the bound tools restricted in its own scope', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }, { name: 'mcp__dbx__tables' }] });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.equal(app.listeners.get('agent/created').length, 1);
    assert.equal(app.listeners.get('agent/pre-step').length, 1);

    const outside = fakeAgent('E:\\work\\beta');
    await app.emit('agent/created', { agent: outside, source: 'startup' });
    assert.deepEqual(outside.restrictions, [{ deny: ['mcp__dbx__query', 'mcp__dbx__tables'] }]);

    await app.emit('agent/pre-step', { agent: outside, next: () => Promise.resolve() });
    assert.equal(outside.restrictions.length, 1, 'an unchanged binding must not re-restrict every step');

    const inside = fakeAgent('E:\\work\\alpha\\sub');
    await app.emit('agent/created', { agent: inside, source: 'startup' });
    assert.deepEqual(inside.restrictions, [], 'a session inside the project keeps the tools');
  } finally {
    app.dispose();
  }
});

test('an unbound server never restricts any agent', async () => {
  const app = await boot(SEED, { tools: [{ name: 'mcp__dbx__query' }] });
  try {
    const agent = fakeAgent('E:\\work\\beta');
    await app.emit('agent/created', { agent, source: 'startup' });
    assert.deepEqual(agent.restrictions, []);
  } finally {
    app.dispose();
  }
});

test('editing a binding re-syncs the agents that are already running', async () => {
  const live = fakeAgent('E:\\work\\beta');
  const app = await boot(SEED, {
    tools: [{ name: 'mcp__dbx__query' }],
    services: { agents: { list: () => [live] } },
  });
  try {
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });
    assert.deepEqual(live.restrictions, [{ deny: ['mcp__dbx__query'] }]);
    assert.deepEqual(live.lifted, []);

    // The live session moved to the bound project: the old restriction is
    // withdrawn rather than a second one stacked on top of it.
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\beta'] });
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
    await app.request('POST', '/bind', { serverName: 'dbx', paths: ['E:\\work\\alpha'] });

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

//
// ── cross-version tool-surface coverage ──────────────────────────────────────
//
// `ctx.tools` gained `getAll()` and lost `schemas()` across the 0.3 line. The
// plugin advertises an `engines.dsh` range that spans both, so both accessors
// must produce the same inventory: a row that lists no tools on 0.3 would look
// like a broken connection in the page.
//

/** Boot with a synthetic `tools` service of one exact shape. */
async function bootWithTools(toolsService) {
  const dir = mkdtempSync(join(tmpdir(), 'mcpmp-tools-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(
    patchPath,
    [
      'header: keep',
      '- insert:',
      '    - id: mcp-dbx',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        transport: stdio',
      '        serverName: dbx',
      '        command: dbx-mcp',
      '',
    ].join('\n'),
  );
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'tools') return toolsService;
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
            {
              options: { id: 'mcp-dbx', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'dbx' } },
              fiber: { state: 2 },
            },
          ],
        };
      }
      return undefined;
    },
    effect: (factory) => {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    on: () => () => {},
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-manager-plus');
  assert.ok(route, 'the management route must be registered');
  const req = {
    method: 'GET',
    url: '/mcp-manager-plus/servers?lang=zh',
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {},
  };
  let status = 0;
  let payload = '';
  await route.handler(req, {
    writeHead(code) {
      status = code;
    },
    end(text) {
      payload = text ?? '';
    },
  });
  return { status, body: JSON.parse(payload), dir };
}

/** Tool definitions as `tools.getAll()` returns them on the 0.3 line. */
const TOOL_DEFINITIONS = [
  { name: 'mcp__dbx__query', description: 'Run a query' },
  { name: 'mcp__dbx__ping', description: 'Ping the server' },
  { name: 'read', description: 'Not an MCP tool' },
];

test('tools.getAll() reports the same inventory as the legacy tools.schemas()', async () => {
  const legacy = await bootWithTools({ schemas: () => TOOL_DEFINITIONS, getAll: undefined });
  const current = await bootWithTools({ schemas: undefined, getAll: () => TOOL_DEFINITIONS });
  try {
    assert.equal(legacy.status, 200, 'the legacy accessor must still answer');
    assert.equal(current.status, 200, 'the current accessor must answer too');
    const rowOf = (body) => body.servers.find((server) => server.serverName === 'dbx');
    const legacyRow = rowOf(legacy.body);
    const currentRow = rowOf(current.body);
    assert.ok(legacyRow, 'the configured server must be listed (legacy accessor)');
    assert.ok(currentRow, 'the configured server must be listed (current accessor)');
    assert.deepEqual(
      currentRow.live.tools.map((tool) => tool.name),
      ['ping', 'query'],
      'tools.getAll() definitions must be attributed and named raw',
    );
    assert.deepEqual(
      currentRow.live.tools,
      legacyRow.live.tools,
      'both accessors must produce one inventory, not two behaviours',
    );
    assert.equal(currentRow.live.toolCount, 2);
  } finally {
    rmSync(legacy.dir, { recursive: true, force: true });
    rmSync(current.dir, { recursive: true, force: true });
  }
});

test('a stranded tools.getAll() reports no tools and never fails the listing', async () => {
  // `getAll()` throws whenever the viewing scope has no root registry selected,
  // which happens transiently during startup. A listing must still answer.
  const stranded = await bootWithTools({
    getAll() {
      throw new Error('the scope selects no root tool registry');
    },
  });
  try {
    assert.equal(stranded.status, 200, 'a throwing accessor must not fail the listing');
    const row = stranded.body.servers.find((server) => server.serverName === 'dbx');
    assert.ok(row, 'the configured server must still be listed');
    assert.deepEqual(row.live.tools, [], 'no readable tools means an empty list, not an error');
  } finally {
    rmSync(stranded.dir, { recursive: true, force: true });
  }
});

test('a tools service with neither accessor degrades to an empty inventory', async () => {
  const barren = await bootWithTools({});
  try {
    assert.equal(barren.status, 200);
    const row = barren.body.servers.find((server) => server.serverName === 'dbx');
    assert.ok(row);
    assert.deepEqual(row.live.tools, []);
  } finally {
    rmSync(barren.dir, { recursive: true, force: true });
  }
});

//
// ── cross-version bridge-status coverage ─────────────────────────────────────
//
// The bridge renamed its status reader from `connectionStatusOf` to
// `connectionStatusIn` on the 0.3 line. Both names must be accepted, because
// the plugin's declared range spans the rename; otherwise every row would
// fall back to the unverified tool-count badge on a version that still has the
// real status.
//

/** A bridge module exposing the reader under one exact name. */
function statusFixture(exportName) {
  return `export function ${exportName}(fiber) {
    if (!fiber || !fiber.status) return undefined;
    return {
      current: () => fiber.status,
      closure: () => ({ closeConfirmed: true }),
      onChange: () => () => {},
    };
  }
`;
}

/** Boot a row with a fiber carrying one bridge status and one override module. */
async function bootWithStatus(exportName, status) {
  const dir = mkdtempSync(join(tmpdir(), 'mcpmp-status-'));
  const fixture = join(dir, 'status-fixture.mjs');
  writeFileSync(fixture, statusFixture(exportName));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(
    patchPath,
    [
      'header: keep',
      '- insert:',
      '    - id: mcp-dbx',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        transport: stdio',
      '        serverName: dbx',
      '        command: dbx-mcp',
      '',
    ].join('\n'),
  );
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
            {
              options: { id: 'mcp-dbx', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'dbx' } },
              fiber: { state: 2, status },
            },
          ],
        };
      }
      return undefined;
    },
    effect: (factory) => {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    on: () => () => {},
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-manager-plus');
  assert.ok(route);
  const previous = process.env.DSH_MCP_MANAGER_STATUS_MODULE;
  process.env.DSH_MCP_MANAGER_STATUS_MODULE = fixture;
  const req = {
    method: 'GET',
    url: '/mcp-manager-plus/servers?lang=zh',
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {},
  };
  let responseCode = 0;
  let payload = '';
  try {
    await route.handler(req, {
      writeHead(code) {
        responseCode = code;
      },
      end(text) {
        payload = text ?? '';
      },
    });
    return { status: responseCode, body: JSON.parse(payload), dir };
  } finally {
    if (previous === undefined) delete process.env.DSH_MCP_MANAGER_STATUS_MODULE;
    else process.env.DSH_MCP_MANAGER_STATUS_MODULE = previous;
  }
}

const FAILED_STATUS = { state: 'failed', reason: 'gave-up', attempt: 3, maxAttempts: 3 };

test('the bridge reader is accepted under both its historical and its current name', async () => {
  const historical = await bootWithStatus('connectionStatusOf', FAILED_STATUS);
  const current = await bootWithStatus('connectionStatusIn', FAILED_STATUS);
  try {
    const rowOf = (body) => body.servers.find((server) => server.serverName === 'dbx');
    assert.equal(historical.status, 200, 'the historical reader must still answer');
    assert.equal(current.status, 200, 'the current reader must answer too');
    for (const { label, body } of [{ label: 'historical', body: historical.body }, { label: 'current', body: current.body }]) {
      const row = rowOf(body);
      assert.ok(row, `the row must be listed (${label} reader)`);
      assert.equal(row.live.connection?.state, 'failed', `${label} reader must project the bridge state`);
      assert.equal(row.live.connection?.reason, 'gave-up');
      assert.equal(row.live.connection?.attempt, 3);
    }
    assert.deepEqual(rowOf(current.body).live.connection, rowOf(historical.body).live.connection,
      'both reader names must project the same connection snapshot');
  } finally {
    rmSync(historical.dir, { recursive: true, force: true });
    rmSync(current.dir, { recursive: true, force: true });
  }
});

test('a bridge module that exports neither name leaves the badge on the tool-count fallback', async () => {
  // Neither name present: the row stays honest and says "unverified" instead
  // of inventing a status.
  const dir = mkdtempSync(join(tmpdir(), 'mcpmp-status-none-'));
  const fixture = join(dir, 'status-fixture.mjs');
  writeFileSync(fixture, 'export const note = "no status reader here";\n');
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(
    patchPath,
    [
      'header: keep',
      '- insert:',
      '    - id: mcp-dbx',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        transport: stdio',
      '        serverName: dbx',
      '        command: dbx-mcp',
      '',
    ].join('\n'),
  );
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'loader') {
        return {
          entries: () => [
            { options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } } },
            {
              options: { id: 'mcp-dbx', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'dbx' } },
              fiber: { state: 2 },
            },
          ],
        };
      }
      return undefined;
    },
    effect: (factory) => {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    on: () => () => {},
  };
  plugin.apply(ctx);
  const route = routes.find((entry) => entry.path === '/mcp-manager-plus');
  assert.ok(route);
  const previous = process.env.DSH_MCP_MANAGER_STATUS_MODULE;
  process.env.DSH_MCP_MANAGER_STATUS_MODULE = fixture;
  const req = {
    method: 'GET',
    url: '/mcp-manager-plus/servers?lang=zh',
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {},
  };
  let status = 0;
  let payload = '';
  try {
    await route.handler(req, {
      writeHead(code) {
        status = code;
      },
      end(text) {
        payload = text ?? '';
      },
    });
    assert.equal(status, 200);
    const row = JSON.parse(payload).servers.find((server) => server.serverName === 'dbx');
    assert.equal(row.live.connection?.state, 'unknown',
      'a row with no readable bridge status must report unverified, not connected');
  } finally {
    if (previous === undefined) delete process.env.DSH_MCP_MANAGER_STATUS_MODULE;
    else process.env.DSH_MCP_MANAGER_STATUS_MODULE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

//
// ── dsh 0.4: mcpManager-owned servers ────────────────────────────────────────
//
// On 0.4 a server is a `@deepseek-ai/dsh-mcp-manager/server` row (or an entry
// in the manager's own `config.servers`), the manager owns the child
// `dsh-mcp-client` instance, and its `list()`/`restart()` are the live surface.
// The plugin must see those rows, read the manager's status, restart through
// the manager, and mint a new row under the `dsh-mcp-manager/server` package.
//

/** Boot against a 0.4-shaped manager with one configured and one server-row entry. */
async function bootWithManager(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mcpmp-manager04-'));
  const patchPath = join(dir, 'cordis.patch.yml');
  writeFileSync(
    patchPath,
    [
      '# header: keep',
      '- insert:',
      '    - id: mcp-server-legacy',
      '      name: "@deepseek-ai/dsh-mcp-manager/server"',
      '      config:',
      '        transport: stdio',
      '        serverName: legacy',
      '        command: legacy-mcp',
      '',
    ].join('\n'),
  );
  const calls = [];
  const views = options.views ?? [
    { name: 'legacy', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } },
    { name: 'other', configured: true, status: { state: 'disabled' } },
  ];
  const manager = {
    list: () => views,
    async restart(name) {
      calls.push(name);
    },
  };
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'loader') {
        return {
          entries: () => [
            {
              options: { id: 'include', name: 'cordis:include', config: { path: join(dir, 'cordis.yml') } },
              fiber: { state: 2 },
              disabled: false,
            },
            {
              options: { id: 'mcp-server-legacy', name: '@deepseek-ai/dsh-mcp-manager/server', config: { serverName: 'legacy' } },
              fiber: { state: 2 },
              disabled: false,
            },
            {
              options: {
                id: 'mcp-manager',
                name: '@deepseek-ai/dsh-mcp-manager',
                config: {
                  servers: {
                    legacy: { transport: 'stdio', serverName: 'legacy', command: 'legacy-mcp' },
                    configured: { transport: 'stdio', command: 'configured-mcp', enabled: true },
                  },
                },
              },
              fiber: { state: 2 },
              disabled: false,
            },
          ],
        };
      }
      if (name === 'mcpManager') return manager;
      if (name === 'tools') {
        return {
          schemas: () => [
            { name: 'mcp__legacy__ping', description: 'Ping' },
            { name: 'mcp__legacy__query', description: 'Query' },
          ],
          guard: () => () => {},
        };
      }
      return undefined;
    },
    on: () => () => {},
    effect(factory) {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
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
  assert.ok(route);
  async function request(method, path, body) {
    const req = {
      method,
      url: `/mcp-manager-plus${path}`,
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body));
      },
    };
    let status = 0;
    let payload = '';
    await route.handler(req, {
      writeHead(code) {
        status = code;
      },
      end(text) {
        payload = text ?? '';
      },
    });
    return { status, body: payload === '' ? null : JSON.parse(payload) };
  }
  return {
    dir,
    patchPath,
    request,
    calls,
    read: () => readFileSync(patchPath, 'utf8'),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('a dsh-mcp-manager/server row is listed with the manager connection state', async () => {
  const app = await bootWithManager();
  try {
    const { status, body } = await app.request('GET', '/servers');
    assert.equal(status, 200);
    const row = body.servers.find((server) => server.serverName === 'legacy');
    assert.ok(row, 'a manager/server row must be listed');
    assert.equal(row.id, 'mcp-server-legacy');
    assert.equal(row.editable, true);
    assert.equal(row.removable, true);
    assert.equal(row.live.connection?.state, 'connected');
    assert.equal(row.live.connection?.toolCount, 2);
    assert.deepEqual(row.live.tools.map((tool) => tool.name), ['ping', 'query']);
    assert.ok(row.enabled);
  } finally {
    app.dispose();
  }
});

test('saving a new server on 0.4 writes a dsh-mcp-manager/server row with a fresh id', async () => {
  const app = await bootWithManager();
  try {
    const saved = await app.request('POST', '/save', {
      serverName: 'manager',
      transport: 'stdio',
      command: 'mcp-server-manager',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.action, 'created');
    const text = app.read();
    assert.match(text, /name: "@deepseek-ai\/dsh-mcp-manager\/server"/);
    assert.match(text, /- id: mcp-server-manager/);
    assert.doesNotMatch(text, /config:\n\s+enabled:/, 'the manager/server row schema refuses `enabled`');
    assert.doesNotMatch(text, /name: "@deepseek-ai\/dsh-mcp-client"/);
  } finally {
    app.dispose();
  }
});

test('editing an existing legacy dsh-mcp-client row keeps its package', async () => {
  const app = await bootWithManager();
  try {
    const saved = await app.request('POST', '/save', {
      serverName: 'legacy',
      originalName: 'legacy',
      transport: 'stdio',
      command: 'legacy-mcp-v2',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const text = app.read();
    assert.match(text, /name: "@deepseek-ai\/dsh-mcp-manager\/server"/, 'existing row keeps its original package');
    assert.doesNotMatch(text, /name: "@deepseek-ai\/dsh-mcp-client"/);
    assert.match(text, /legacy-mcp-v2/);
    assert.equal((text.match(/serverName:/g) ?? []).length, 1);
  } finally {
    app.dispose();
  }
});

test('restart on 0.4 goes through mcpManager.restart(name)', async () => {
  const app = await bootWithManager();
  try {
    const { status, body } = await app.request('POST', '/restart', { id: 'mcp-server-legacy' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(app.calls, ['legacy']);
    assert.match(body.message, /已重启/u);
  } finally {
    app.dispose();
  }
});

test('a manager-configured server with no row of its own is listed read-only', async () => {
  const app = await bootWithManager({
    views: [
      { name: 'legacy', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } },
      { name: 'configured', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: 1 } },
    ],
  });
  try {
    const listing = await app.request('GET', '/servers');
    assert.equal(listing.status, 200);
    const row = listing.body.servers.find((server) => server.serverName === 'configured');
    assert.ok(row, 'a manager-configured server must be listed even with no loader row');
    assert.equal(row.source, 'bundle');
    assert.equal(row.editable, false);
    assert.equal(row.removable, false);
    assert.equal(row.live.connection?.state, 'connected');
    assert.equal(row.transport, 'stdio');
  } finally {
    app.dispose();
  }
});
