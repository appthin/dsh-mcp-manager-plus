/**
 * Composition check: compose the Web profile's bundle, profile and home
 * layers, and assert this plugin's row resolves to a loadable
 * package with a client bundle the module system can serve.
 *
 * Run with:  node test/compose.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { composeProfile, profileDir, profileRequire } from './helpers/profile.mjs';

const appBoot = profileRequire('@deepseek-ai/dsh-app-boot');
const ROW_ID = 'mcp-manager-plus';
const PACKAGE = 'dsh-mcp-manager-plus';

test('DSH 0.3.0-rc.1 accepts the plugin without a version exemption', {
  skip: !appBoot.evaluatePluginCompatibility,
}, () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(appBoot.evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.1'), undefined);
});

test('every profile bundle layer resolves, so a missing one is caught here', () => {
  const entries = composeProfile();
  assert.ok(entries.length > 0, 'the composed tree must not be empty');
});

test('the manager row is inserted with the package name the loader will import', () => {
  const entries = composeProfile();
  const row = entries.find((entry) => entry.id === ROW_ID);
  assert.ok(row, `row ${ROW_ID} must exist in the composed tree`);
  assert.equal(row.name, PACKAGE);
  assert.notEqual(row.disabled, true, 'the row must start enabled');
});

test('no two bundles insert the same row id (a duplicate id is a hard boot failure)', () => {
  const entries = composeProfile();
  const ids = entries.map((entry) => entry.id).filter((id) => typeof id === 'string');
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], `duplicate loader entry ids: ${duplicates.join(', ')}`);
});

test('the package entry artifact the loader will import exists', () => {
  const dir = join(profileDir, 'node_modules', PACKAGE);
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const entry = manifest.exports?.['.']?.default ?? manifest.main;
  assert.ok(entry, 'the package must declare an entry');
  assert.ok(existsSync(join(dir, entry)), `entry artifact ${entry} must exist`);
});

test('the client bundle the module system will serve exists and is non-empty', () => {
  const dir = join(profileDir, 'node_modules', PACKAGE);
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.equal(manifest.dsh?.client?.platform, 'web', 'the package must declare a web client');
  const clientRel = manifest.exports?.['./client'];
  assert.equal(typeof clientRel, 'string', 'the package must export ./client');
  const clientPath = join(dir, clientRel);
  assert.ok(existsSync(clientPath), `client artifact ${clientRel} must exist`);
  assert.ok(statSync(clientPath).size > 0, 'the client bundle must not be empty');
  // The bundle protocol: the shell needs a factory registered under this id.
  const source = readFileSync(clientPath, 'utf8');
  assert.match(source, /__ModuleLoader__\.load\(/);
  assert.match(source, new RegExp(`id:\\s*'${PACKAGE}'`));
});

test('the host half imports cleanly from the profile', async () => {
  const dir = join(profileDir, 'node_modules', PACKAGE);
  const mod = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href);
  assert.equal(mod.name, PACKAGE);
  // `webServer` serves the settings page's API; `tools` is what project
  // bindings enforce through (a global guard plus agent-scoped restrictions),
  // so both are hard dependencies rather than `ctx.get` probes.
  assert.deepEqual(mod.inject, ['webServer', 'tools']);
  assert.equal(typeof mod.apply, 'function');
});
