import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pin = JSON.parse(readFileSync(join(root, 'graphify.lock.json'), 'utf8'));
const tools = join(root, '.tools');
const venv = join(tools, 'graphify-venv');
const python = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const env = {
  ...process.env,
  UV_CACHE_DIR: join(tools, 'uv-cache'),
  UV_PYTHON_INSTALL_DIR: join(tools, 'python'),
  GRAPHIFY_NO_AUTO_REFRESH: '1',
  GRAPHIFY_NO_TIPS: '1',
  PYTHONHASHSEED: '0',
};

function run(command, args, cwd = root, capture = false) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}). ${capture ? result.stderr : ''}`);
  return result.stdout?.trim();
}

function graph(args, cwd = root, capture = false) {
  if (!existsSync(python)) throw new Error('Install the pinned Graphify tool first: npm run graph:setup');
  return run(python, ['-m', 'graphify', ...args], cwd, capture);
}

function build(cwd = root) {
  graph(['extract', '.', '--code-only'], cwd);
  graph(['cluster-only', '.', '--no-label'], cwd);
}

function selftest() {
  const fixture = mkdtempSync(join(tmpdir(), 'switchboard-graphify-'));
  try {
    for (const file of ['.graphifyignore', '.graphifyrc']) {
      writeFileSync(join(fixture, file), readFileSync(join(root, file)));
    }
    mkdirSync(join(fixture, 'data'));
    mkdirSync(join(fixture, 'work'));
    mkdirSync(join(fixture, 'public'));
    writeFileSync(join(fixture, 'app.mjs'), 'export function intakeRequest(name) { return name.trim(); }\n');
    writeFileSync(join(fixture, 'data', 'customer.mjs'), 'export function privateCustomerCanary() {}\n');
    writeFileSync(join(fixture, 'work', 'demo.mjs'), 'export function privateWorkCanary() {}\n');
    writeFileSync(join(fixture, 'public', 'voice-client.js'), 'export function generatedBundleCanary() {}\n');
    writeFileSync(join(fixture, '.env'), 'SECRET=privateEnvironmentCanary\n');
    build(fixture);
    const content = readFileSync(join(fixture, 'graphify-out', 'graph.json'), 'utf8');
    const data = JSON.parse(content);
    assert.ok(data.nodes?.some(n => JSON.stringify(n).includes('intakeRequest')), '.mjs source must be indexed');
    assert.doesNotMatch(content, /privateCustomerCanary|privateWorkCanary|generatedBundleCanary|privateEnvironmentCanary/);
    assert.ok(existsSync(join(fixture, 'graphify-out', 'graph.html')), 'interactive graph must be generated');
    assert.ok(existsSync(join(fixture, 'graphify-out', 'GRAPH_REPORT.md')), 'report must be generated');
    const answer = graph(['explain', 'intakeRequest'], fixture, true);
    assert.match(answer, /intakeRequest/);
    console.log('Graphify self-check passed: JavaScript modules, exclusions, report, HTML and query.');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

try {
  const [action = 'build', ...args] = process.argv.slice(2);
  if (action === 'setup') {
    mkdirSync(tools, { recursive: true });
    run('uv', ['venv', '--python', pin.python, venv]);
    let requirement = `graphifyy @ git+${pin.repository}.git@${pin.commit}`;
    if (args[0]) {
      const source = resolve(args[0]);
      assert.equal(run('git', ['rev-parse', 'HEAD'], source, true), pin.commit, 'source commit must match graphify.lock.json');
      assert.equal(run('git', ['status', '--porcelain'], source, true), '', 'source must be an unmodified checkout');
      requirement = source;
    }
    // Upstream query imports anyio from its optional server module; no MCP server is needed.
    run('uv', ['pip', 'install', '--python', python, requirement, `anyio==${pin.anyio}`]);
    assert.equal(run(python, ['-c', 'from importlib.metadata import version; print(version("graphifyy"))'], root, true), pin.version);
    writeFileSync(join(tools, 'graphify-installed.json'), JSON.stringify(pin, null, 2) + '\n');
    console.log(`Installed Graphify ${pin.version} locally at .tools/graphify-venv.`);
  } else if (action === 'build') {
    build();
  } else if (action === 'test') {
    selftest();
  } else if (['query', 'explain', 'path'].includes(action) && args.length) {
    graph([action, ...args]);
  } else {
    throw new Error('Use setup [pinned-source-directory], build, test, query <question>, explain <symbol> or path <from> <to>.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
