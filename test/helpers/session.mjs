// A Claude Code session with the plugin installed, as far as its scripts and hooks can tell.
//
// Every fault that stopped the first real run was invisible to the unit tests, because each half was tested
// under conditions of its own: hooks with a string where the host sends an object, a shared state folder set by
// the test, bare agent names. This reproduces what the host documents instead:
//
//   - hook processes get CLAUDE_PLUGIN_ROOT, CLAUDE_PLUGIN_DATA and CLAUDE_PROJECT_DIR; shell commands do not
//   - a plugin's agent is reported as `groundtruth:<name>`
//   - tool results are objects
//   - hooks and shell commands are told the same session id
//   - which hook runs is decided by hooks/hooks.json, so an unregistered hook does nothing here either
//
// https://code.claude.com/docs/en/hooks and https://code.claude.com/docs/en/plugins/manifest-reference

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const URL_ = 'https://github.com/acme/sample';
export const KEY = 'acme.sample';

// Letters, digits, `_`, `-` and `|` name tools or agents exactly. Anything else is a regular expression.
const matches = (matcher, value) => (/^[\w|-]*$/.test(matcher) ? !matcher || matcher.split('|').includes(value) : new RegExp(matcher).test(value));

export function withSession(files, fn, { started = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gt-session-')));
  const [home, project, origin] = ['home', 'project', 'origin'].map((d) => join(dir, d));
  const plugin = join(home, '.claude/plugins/cache/fyrlabs/groundtruth/0.0.0');
  for (const d of [dirname(plugin), project, origin]) mkdirSync(d, { recursive: true });
  symlinkSync(ROOT, plugin);

  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:GROUNDTRUTH_|CLAUDE)/.test(k)));
  const shell = { ...clean, HOME: home, CLAUDE_CODE_SESSION_ID: 's', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: URL_ };
  const hookEnv = { ...shell, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_DATA: join(home, '.claude/plugins/data/groundtruth-fyrlabs'), CLAUDE_PROJECT_DIR: project };

  const git = (...args) => execFileSync('git', args, { cwd: origin, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(origin, name)), { recursive: true });
    writeFileSync(join(origin, name), body);
  }
  git('init', '-q', '-b', 'main');
  git('add', '-A', '-f');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

  const commandsFor = (payload) => {
    const { hooks } = JSON.parse(readFileSync(join(ROOT, 'hooks/hooks.json'), 'utf8'));
    const subject = payload.tool_name ?? payload.agent_type ?? '';
    return (hooks[payload.hook_event_name] || []).filter((h) => matches(h.matcher ?? '', subject)).flatMap((h) => h.hooks.map((x) => x.command));
  };
  const parse = (out) => JSON.parse(out.trim() || '{}');
  const hook = (payload, { cwd = project, session = 's' } = {}) => commandsFor(payload)
    .map((command) => parse(spawnSync('sh', ['-c', command], { cwd, env: { ...hookEnv, CLAUDE_CODE_SESSION_ID: session }, encoding: 'utf8', input: JSON.stringify({ session_id: session, cwd, ...payload }) }).stdout))
    .reduce((a, b) => ({ ...a, ...b }), {});

  const clone = join(home, '.cache/groundtruth/sources', KEY);
  const agent = (name, id) => {
    const who = { agent_id: id, agent_type: `groundtruth:${name}` };
    const tool = (tool_name, tool_input, tool_response) => hook({ hook_event_name: 'PostToolUse', ...who, tool_name, tool_input, tool_response });
    return {
      read(file, content = readFileSync(join(clone, file), 'utf8')) {
        const n = content.split('\n').length;
        return tool('Read', { file_path: join(clone, file) }, { type: 'text', file: { filePath: join(clone, file), content, numLines: n, startLine: 1, totalLines: n } });
      },
      fetch(url, result = 'page text', code = 200) {
        return tool('WebFetch', { url, prompt: 'x' }, { bytes: 1, code, codeText: '', result, durationMs: 1, url });
      },
      // Whether the host would let the agent make this call.
      may: (tool_name, tool_input, options) => !refused(hook({ hook_event_name: 'PreToolUse', ...who, tool_name, tool_input }, options)),
      start: (options) => hook({ hook_event_name: 'SubagentStart', ...who }, options),
      stop: (message, { model, ...options } = {}) => hook({ hook_event_name: 'SubagentStop', ...who, model, stop_hook_active: false, last_assistant_message: message }, options),
      handback: (message) => hook({ hook_event_name: 'PreToolUse', ...who, tool_name: 'SubagentHandback', tool_input: { message } }),
      stopLater: (message) => new Promise((done) => {
        const payload = { hook_event_name: 'SubagentStop', ...who, last_assistant_message: message, cwd: project };
        const child = spawn('sh', ['-c', commandsFor(payload)[0]], { cwd: project, env: hookEnv });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.on('close', () => done(parse(out)));
        child.stdin.end(JSON.stringify(payload));
      }),
    };
  };

  const refused = (out) => out.hookSpecificOutput?.permissionDecision === 'deny';
  // The session's own work: may it run this command, use this tool; and what the user writes.
  const bash = (command, options) => !refused(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }, options));
  const may = (tool_name, tool_input, options) => !refused(hook({ hook_event_name: 'PreToolUse', tool_name, tool_input }, options));
  const says = (prompt, options) => hook({ hook_event_name: 'UserPromptSubmit', prompt }, options);

  // As the orchestrator runs them: a shell command in the project folder, or `in` another one.
  const scriptIn = (cwd, env, name, ...args) => {
    const input = typeof args.at(-1) === 'object' ? JSON.stringify(args.pop()) : undefined;
    return spawnSync(process.execPath, [join(plugin, 'scripts', name), ...args], { cwd, env: { ...shell, ...env }, encoding: 'utf8', input });
  };
  const script = (name, ...args) => scriptIn(project, {}, name, ...args);
  const ticket = (stage, key = KEY) => {
    const out = script('state.mjs', 'ticket', key, stage);
    if (out.status !== 0) throw new Error(`no ticket: ${out.stderr}`);
    return out.stdout.trim().split(' ')[1];
  };
  const state = join(project, '.claude/groundtruth');
  const stored = (stage, key = KEY) => {
    try {
      return JSON.parse(readFileSync(join(state, 'repos', key, `${stage}.json`), 'utf8'));
    } catch {
      return null;
    }
  };

  const done = () => rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    if (started) {
      script('state.mjs', 'start', '--targets', URL_, '--new', URL_);
      const cloned = script('clone.mjs', URL_);
      if (cloned.status !== 0) throw new Error(`clone failed: ${cloned.stdout}${cloned.stderr}`);
      script('state.mjs', 'approve');
    }
    result = fn({ dir, home, project, plugin, clone, state, script, scriptIn, hook, bash, may, says, agent, ticket, stored });
  } catch (error) {
    done();
    throw error;
  }
  if (result?.then) return result.finally(done);
  done();
  return result;
}
