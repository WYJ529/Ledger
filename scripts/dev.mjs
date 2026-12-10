#!/usr/bin/env node
/* eslint-disable security/detect-non-literal-fs-filename */
// Cross-platform local runner for Ledger backend, Android app, and test suites.
// Usage: node scripts/dev.mjs <backend|android|test:backend|test:android> [args...]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const gradleCmd = isWin ? 'gradlew.bat' : './gradlew';

/** @param {string} command @param {string[]} args @param {string} [cwd] */
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: isWin && command.endsWith('.cmd') });
  if (result.error) throw result.error;
  if (result.status !== 0) { process.exitCode = result.status ?? 1; throw new Error(`${command} exited with status ${result.status ?? 1}`); }
}

/** @param {string} command @param {string[]} args @param {string} [cwd] */
function capture(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

/** @param {string} filePath @param {string} key */
function readProp(filePath, key) {
  if (!existsSync(filePath)) return '';
  const prefix = `${key}=`;
  const line = readFileSync(filePath, 'utf8').split(/\r?\n/).find(entry => entry.startsWith(prefix));
  return line ? line.slice(prefix.length).trim().replace(/^["']|["']$/g, '').replace(/\\\\/g, '\\') : '';
}

/** @param {string} url */
async function waitForHealth(url) {
  for (let i = 0; i < 120; i++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return true;
    } catch { /* retry */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return false;
}

async function startBackend() {
  const envFile = path.join(root, 'backend', '.env');
  if (!existsSync(envFile)) throw new Error('Missing backend/.env — copy backend/.env.example first.');
  const port = readProp(envFile, 'PORT') || '3000';
  const healthUrl = process.env.BACKEND_HEALTH_URL ?? `http://localhost:${port}/health`;
  run('docker', ['compose', 'up', '--build', '-d']);
  if (!await waitForHealth(healthUrl)) throw new Error(`Backend not healthy at ${healthUrl}. Check: docker compose logs backend`);
  process.stdout.write(`Backend is up (${healthUrl}). Stop with: docker compose down\n`);
}

function resolveAndroidSdk() {
  const sdk = process.env.ANDROID_HOME ?? readProp(path.join(root, 'frontend', 'local.properties'), 'sdk.dir');
  if (!sdk || !existsSync(sdk)) throw new Error('Set ANDROID_HOME or sdk.dir in frontend/local.properties.');
  return {
    adb: path.join(sdk, 'platform-tools', isWin ? 'adb.exe' : 'adb'),
    emulator: path.join(sdk, 'emulator', isWin ? 'emulator.exe' : 'emulator'),
  };
}

/** @param {string} adb @param {string} emulator */
async function ensureEmulator(adb, emulator) {
  if (/^emulator-\d+\s+device$/m.test(capture(adb, ['devices']))) return;
  const avd = process.env.AVD_NAME ?? 'Pixel_9';
  const avds = capture(emulator, ['-list-avds']).split(/\r?\n/).map(line => line.trim());
  if (!avds.includes(avd)) throw new Error(`No AVD named '${avd}'. Create it in Android Studio or set AVD_NAME.`);
  spawn(emulator, ['-avd', avd, '-no-snapshot-save'], { detached: true, stdio: 'ignore' }).unref();
  run(adb, ['wait-for-device']);
  for (let i = 0; i < 120; i++) {
    if (capture(adb, ['shell', 'getprop', 'sys.boot_completed']) === '1') return;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error('Emulator did not finish booting.');
}

async function startAndroid() {
  const { adb, emulator } = resolveAndroidSdk();
  await ensureEmulator(adb, emulator);
  const frontendDir = path.join(root, 'frontend');
  run(gradleCmd, ['installDebug'], frontendDir);
  const gradleText = readFileSync(path.join(frontendDir, 'app', 'build.gradle.kts'), 'utf8');
  const appId = gradleText.match(/applicationId\s*=\s*"([^"]+)"/)?.[1];
  if (!appId) throw new Error('Could not resolve applicationId from frontend/app/build.gradle.kts.');
  run(adb, ['shell', 'monkey', '-p', appId, '-c', 'android.intent.category.LAUNCHER', '1']);
}

/** @param {string} suite */
function discoverKotlinTestClasses(suite) {
  const dir = path.join(root, 'frontend', 'app', 'src', 'androidTest', 'java', 'com', 'example', 'cpen321application', suite);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.endsWith('Test.kt')).sort().map(name => {
    const lines = readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/);
    const pkgLine = lines.find(line => line.trimStart().startsWith('package '));
    const pkg = pkgLine?.trim().split(/\s+/)[1];
    const clsLine = lines.find(line => /^(?:internal )?(?:class|object) /.test(line.trimStart()));
    const clsToken = clsLine?.trim().replace(/^internal /, '').split(/\s+/)[1];
    const cls = clsToken?.replace(/[^A-Za-z0-9_].*/, '');
    if (!pkg || !cls) throw new Error(`Could not resolve test class from ${name}`);
    return `${pkg}.${cls}`;
  });
}

/** @param {string[]} args */
function testBackend(args) {
  const suite = args[0] ?? 'all';
  const scriptMap = new Map([['all', 'test'], ['api', 'test:api'], ['unit', 'test:unit'], ['nfr', 'test:nfr']]);
  const npmScript = scriptMap.get(suite);
  if (!npmScript) throw new Error(`Unknown backend suite '${suite}' (expected all, api, unit, or nfr).`);
  run(npmCmd, ['run', npmScript, ...(args.length > 1 ? ['--', ...args.slice(1)] : [])], path.join(root, 'backend'));
}

/** @param {string[]} args */
function testAndroid(args) {
  const suite = args[0] ?? 'unit';
  const frontendDir = path.join(root, 'frontend');
  if (suite === 'unit') { run(gradleCmd, ['testDebugUnitTest', ...args.slice(1)], frontendDir); return; }
  if (!['e2e', 'ui', 'integration'].includes(suite)) {
    throw new Error(`Unknown Android suite '${suite}' (expected unit, e2e, ui, or integration).`);
  }
  const classes = discoverKotlinTestClasses(suite);
  if (classes.length === 0) throw new Error(`No instrumented tests found for suite '${suite}'.`);
  if (args.includes('--list-only')) { process.stdout.write(`${classes.join('\n')}\n`); return; }
  const extra = args.slice(1).filter(arg => arg !== '--list-only');
  run(gradleCmd, [':app:connectedDebugAndroidTest', `-Pandroid.testInstrumentationRunnerArguments.class=${classes.join(',')}`, ...extra], frontendDir);
}

try {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'backend') await startBackend();
  else if (command === 'android') await startAndroid();
  else if (command === 'test:backend') testBackend(rest);
  else if (command === 'test:android') testAndroid(rest);
  else throw new Error('Usage: node scripts/dev.mjs <backend|android|test:backend|test:android> [args...]');
} catch (error) {
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  if (!process.exitCode) process.exitCode = 1;
}
