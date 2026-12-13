import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');
export const profileDir = join(dshHome, 'profiles', 'web');
export const profileRequire = createRequire(join(profileDir, 'package.json'));

/** Compose the Web profile in boot order without running plugins or rewriting any files. */
export function composeProfile() {
  const boot = profileRequire('@deepseek-ai/dsh-app-boot');
  const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
  const layers = [];
  for (const bundle of manifest.dsh.profile.bundles) {
    const dir = boot.resolveBundleDir('dsh', bundle, join(dshHome, '..'), profileDir);
    const patch = boot.readProfileManifest('dsh', dir).dsh?.bundle?.patch;
    if (typeof patch !== 'string' || patch === '') continue;
    layers.push(boot.loadOverlayPatches('dsh', join(dir, patch)));
  }
  for (const dir of [profileDir, dshHome]) {
    const path = join(dir, 'cordis.patch.yml');
    if (existsSync(path)) layers.push(boot.loadOverlayPatches('dsh', path));
  }
  return boot.composeEntries(layers);
}
