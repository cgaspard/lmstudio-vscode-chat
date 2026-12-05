#!/usr/bin/env node
// Engine QA: run test/engine against the BUILT engine (opencode-sdk/), from a
// copy outside the repo, the way the installed extension loads it.
//
//   node scripts/build-opencode-sdk.js   (once per SDK bump; the host target)
//   npm run test:engine
//
// The run gets a private HOME (with a ~/.claude/CLAUDE.md the engine must not
// read) and a PATH whose `opencode-pty` records being started (the engine must
// not start one). The engine's own data lives under the same temp dir.

const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const SDK = path.join(ROOT, 'opencode-sdk');
const OUT = path.join(ROOT, 'out-engine');

async function main() {
  const host = `${process.platform}-${process.arch}`;
  const stamp = path.join(SDK, 'version');
  if (!fs.existsSync(stamp)) {
    throw new Error(`no built engine in ${SDK}: run \`node scripts/build-opencode-sdk.js\` first`);
  }
  const [version, target] = fs.readFileSync(stamp, 'utf8').trim().split('\n');
  if (target !== host) {
    throw new Error(`opencode-sdk/ was built for ${target}; rebuild it for this host (${host})`);
  }
  console.log(`[test-engine] @opencode/sdk ${version} (${target})`);

  fs.rmSync(OUT, { recursive: true, force: true });
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'test', 'engine', 'engine.etest.ts')],
    outdir: OUT,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: 'inline',
    logLevel: 'warning',
    alias: { vscode: path.join(ROOT, 'test', 'engine', 'vscode-stub.ts') },
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-qa-'));
  try {
    const ext = path.join(tmp, 'ext');
    fs.cpSync(SDK, path.join(ext, 'opencode-sdk'), { recursive: true });
    const home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'QA-HOME-CLAUDE-MD\n');
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const marker = path.join(tmp, 'opencode-pty-started');
    // The engine must keep its scratch files under its private root (#18):
    // give the run its own system temp dir so the test can check it stays empty.
    const systmp = path.join(tmp, 'systmp');
    fs.mkdirSync(systmp);
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(bin, 'opencode-pty.cmd'), `@echo off\r\necho started > "${marker}"\r\nexit /b 1\r\n`);
    } else {
      fs.writeFileSync(path.join(bin, 'opencode-pty'), `#!/bin/sh\necho started > "${marker}"\nexit 1\n`, { mode: 0o755 });
    }
    const res = cp.spawnSync(process.execPath, ['--no-warnings', '--test', '--test-concurrency=1', path.join(OUT, 'engine.etest.js')], {
      cwd: tmp,
      stdio: 'inherit',
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        QA_EXT: ext,
        QA_ROOT: path.join(tmp, 'engine'),
        QA_WORK: path.join(tmp, 'work'),
        QA_PTY_MARKER: marker,
        QA_SYSTMP: systmp,
        TMPDIR: systmp,
        TEMP: systmp,
        TMP: systmp,
      },
    });
    process.exitCode = res.status ?? 1;
  } finally {
    if (!process.env.KEEP_ENGINE_QA) {
      fs.rmSync(tmp, { recursive: true, force: true });
    } else {
      console.log(`[test-engine] kept ${tmp}`);
    }
  }
}

main().catch((err) => {
  console.error(`[test-engine] ${err.message}`);
  process.exit(1);
});
