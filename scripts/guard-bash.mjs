#!/usr/bin/env node
// PreToolUse guard for Bash.
//
// Groundtruth clones and reads repositories it does not control, so an injected instruction plus a
// shell is the worst available combination. This blocks the shapes that matter: fetching and
// executing remote code, exfiltration of the user's own credentials, writes outside the state
// directory, and mutation of the clones the pipeline treats as read-only.
//
// Bash permission rules are not a security boundary in their own right — the docs note they match
// command *text*, so the same program invoked differently escapes them. That is precisely why this
// exists alongside them rather than instead of them.

import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { PLUGIN_ROOT, allow, cloneRoot, deny, enter, logEvent, stateRoot } from './hook-lib.mjs';
import { canonical, contains } from './hook-paths.mjs';

const { tool_input: input = {}, cwd = process.cwd() } = await enter();
const command = String(input.command || '');
if (!command) allow();

// Secrets this pipeline has no reason to read. The threat is exfiltration of the *user's* files —
// which is worse than a repo producing a wrong verdict, and was entirely absent from the original
// threat model.
const SECRET_PATTERNS = [
  // Match the secret itself, wherever it appears: a tilde, a $HOME, or an absolute path, with any
  // flag or quoting in between. Anchoring on the leading command let `cat ~/.ssh/id_rsa` through.
  // The secret path itself, so it is caught wherever the command mentions it — including archive
  // tools that name a whole directory rather than a single key file.
  // Covers ~, $HOME, ${HOME}, and absolute paths for any user, including /root.
  { re: /(?:^|[\s"'`(=|;&/])(?:~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/Users\/[^/]+|\/root)(?:\/|(?=[\s"'`;|&)]))[^\s"'`|;&]*\.ssh\b|(?:^|[\s"'`(=|;&/])(?:~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/Users\/[^/]+|\/root)(?:\/|(?=[\s"'`;|&)]))[^\s"'`|;&]*\.(?:aws\/credentials|gnupg|npmrc|netrc|git-credentials|claude\.json|docker\/config\.json|kube\/config|config\/gh\/hosts\.yml)(?:\b|\/|$)/, why: 'accessing a credential store' },
  { re: /(?:^|[\s"'`(=|;&])[^\n]*\.env(?:\.[a-z]+)?(?:\b|["'`\s])/i, why: 'reading a dotenv file' },
  { re: /\b(?:curl|wget|nc|ncat|telnet)\b[^\n]*(?:\/dev\/tcp\/|\$\(|`)/i, why: 'network access with command substitution' },
  // Any interpreter, not just sh: `| python3` and `| node` fetch-and-run just as effectively.
  // A fetch piped into any executable, not a fixed list of shells. `| python3` fetches and runs just
  // as effectively as `| sh`, and enumerating interpreters loses to the next one that appears.
  { re: /(?:curl|wget|fetch)\b[^|\n]*\|\s*(?:sudo\s+)?(?:[a-z0-9_./-]*\s*)*[a-z0-9_./-]+\b/i, why: 'piping fetched content into another program' },
  { re: /\b(?:python3?|node|ruby|perl|php)\b[^\n]{0,40}\s-c\s+["'`]?\s*\$\(/, why: 'running shell substitution as a script argument' },
  { re: /\b(?:sh|bash|zsh|python3?|node|ruby|perl)\s+-c\s*["']?\s*\$\(/, why: 'running shell substitution as a script argument' },
  { re: /\b(?:eval|exec)\b\s*\(?\s*\$/, why: 'evaluating a shell variable' },
  { re: /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*|-[a-zA-Z]*[fF][a-zA-Z]*)\s+(?:\/|~|\$HOME|\*|\.\.?(?:\s|$))/ , why: 'recursive deletion of a root, home, or parent path' },
  { re: /\b(?:mkfs|fdisk|parted|diskutil\s+(?:erase|partition))\b|\bof=\/dev\//, why: 'writing directly to a block device' },
  { re: /\bdd\b[^\n]*\bof=/, why: 'writing directly to a device or file with dd' },
  { re: /\bhistory\s+-c\b|\b(?:unset|unsetenv)\s+HISTFILE\b/, why: 'clearing shell history' },
  // An interpreter can write any file, so it subsumes every write guard in this file. Denying the
  // interpreters outright is blunt but honest: a command-text denylist cannot otherwise tell
  // `node -e "write a skill"` from `node -e "read a file"`, and one interpreter left open defeats all
  // of it. Legitimate pipeline work goes through the scripts in scripts/, which is why this is
  // limited to inline-code forms (`-e`, `-c`) rather than `node script.mjs`.
  { re: /\b(?:python3?|node|ruby|perl|php)\b[^\n]{0,40}\s-[ec]\s/, why: 'running inline interpreter code, which can write any file' },
  { re: /\bbase64\b[^\n|]*\|\s*(?:ba)?sh\b|\becho\b[^\n|]*\|\s*base64\s+-d\b/, why: 'decoding and executing encoded payloads' },
];

for (const { re, why } of SECRET_PATTERNS) {
  if (re.test(command)) {
    logEvent('bash-denied', { command, why });
    deny(`Blocked: ${why}. Groundtruth clones and inspects repositories it does not control, so a ` +
      'prompt-injected agent must not be able to fetch and run remote code, read the user\'s ' +
      'credentials, or erase their files. If this command is genuinely needed, run it yourself ' +
      'outside the agent.');
  }
}

// One of this plugin's own scripts, run plainly: `node <plugin>/scripts/x.mjs` and arguments, nothing chained,
// piped, substituted or redirected. These scripts are what touches the clones, and an address containing the word
// `install` or ending in `.git` was once enough to refuse the clone step itself. A line break ends a command, so
// none is allowed.
const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PLUGIN_ROOTS = [PLUGIN_ROOT, process.env.CLAUDE_PLUGIN_ROOT && resolve(process.env.CLAUDE_PLUGIN_ROOT)].filter(Boolean);
const PLAIN_WORDS = `(?: +(?:'[^'\\n]*'|"[^"$\`\\\\\\n]*"|[^\\s'"\`$;&|<>()\\\\]+))*`;
const OWN_SCRIPT = new RegExp(`^ *node +(["']?)(?:${PLUGIN_ROOTS.map(escapeRegExp).join('|')})/scripts/[a-z-]+\\.mjs\\1${PLAIN_WORDS}(?: +2>&1)? *$`);
const ownScript = OWN_SCRIPT.test(command);

// Which folders a command reaches. Spelling matters in both directions. Matching any path with `groundtruth` in it
// refused work in a project of that name and in this plugin's own source. Matching only the configured path, as an
// earlier revision did, let `git -C ~/.cache/groundtruth/... pull` through. So every word is resolved to the file it
// names, from the shell's folder and from any folder the command itself moves to.
const HOME = homedir();
const known = { HOME, GROUNDTRUTH_CLONE_DIR: process.env.GROUNDTRUTH_CLONE_DIR, GROUNDTRUTH_STATE_DIR: process.env.GROUNDTRUTH_STATE_DIR };
const expanded = Object.entries(known).reduce((text, [name, value]) => (value
  ? text.replace(new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, 'g'), () => value)
  : text), command).replace(/(^|[\s"'`(=|;&:<>])~(?=\/|$|[\s"'`;|&)])/g, (_, before) => before + HOME);
const words = [...new Set(expanded.split(/[\s;|&<>()='"`\\]+/).filter(Boolean))];
const bases = [canonical(cwd)];
let at = bases[0];
for (const [, target] of expanded.matchAll(/(?:\b(?:cd|pushd)\s+(?:-\S*\s+)*|\s-C\s*|--(?:git-dir|work-tree|directory)[\s=]+)["']?([^\s"';&|)]+)/g)) {
  at = resolve(at, target);
  bases.push(at, resolve(bases[0], target));
}
// A command built to be too large to look at counts as reaching everything. Left to run out of time, this hook would
// let it through. Looking up a path takes as long as the path is deep, hence the lengths.
const tooLarge = bases.reduce((sum, base) => sum + base.length, 0) * words.length > 2e6;
const named = tooLarge ? [] : [...new Set([...bases, ...bases.flatMap((base) => words.map((word) => resolve(base, word)))])].map(canonical);
const within = (root, path) => path === root || path.startsWith(root + sep);
const DESTROYS = /\b(?:rm|mv|chmod|chown|shred)\b/;
function reaches(folder) {
  if (tooLarge) return true;
  const root = canonical(folder);
  // The text as well, for a path inside quotes with a space in it, or on a volume that ignores capitals.
  if ([folder, root].some((r) => new RegExp(`${escapeRegExp(r)}(?![\\w.-])`, 'i').test(expanded))) return true;
  if (named.some((path) => within(root, path))) return true;
  // `rm -rf` on a folder that holds it. Not the folder the shell is in, which holds the state of every run and is
  // where ordinary work happens. The home folder and above are covered by the patterns above and below.
  return DESTROYS.test(command) && named.some((path) => within(path, root) && !within(path, canonical(HOME)) && path !== bases[0]);
}

// The clones, the quarantine store and the record of which sessions are guarded all sit in the last one. The two
// patterns are for a folder reached through a variable this hook cannot see into.
const OURS = join(HOME, '.cache', 'groundtruth');
const touchesClone = !ownScript && (reaches(cloneRoot()) || reaches(OURS) ||
  /\.cache\/groundtruth(?![\w.-])|\$(?:\w+|\{\w+\})["']?\/groundtruth(?![\w.-])/i.test(command));

// Redirects: `>`, `>>` and `n>`, but not `2>&1` or `&>`, which duplicate a descriptor rather than write
// a file, and not `->` or `=>`. The previous pattern required a digit before the `>`, so `echo x > <file>`
// — the most ordinary way to write a file — was not a mutation at all, and inside a clone that is the
// thing this guard exists to stop.
// Deliberately crude: it cannot tell a redirect from a `>` inside a quoted pattern, so
// `grep "a > b" <clone>/f` is denied. A false positive on a read is the safe direction for a guard
// whose whole job is refusing writes into a directory the pipeline trusts.
// The character before the `>` must not be a letter or underscore, so `a>b` in code is not a
// redirect, and not `=` or `-`, so `=>` and `->` are not redirects. A digit is allowed, because
// `2>>file` is a file-descriptor-numbered append and does write.
// Output thrown away is not a write, and `2>/dev/null` on a search is as common as the search.
const REDIRECT = /(?:^|[^A-Za-z_>=-])>{1,2}\s*(?![-=&])\S/;
const MUTATOR = /\b(?:rm|mv|cp|chmod|chown|ln|mkdir|tee|dd|install|touch|truncate|shred)\b|\bsed\s+-i/;
const MUTATING = new RegExp(`${MUTATOR.source}|[^\\n]*${REDIRECT.source}`);
const writing = command.replace(/(?:\b[0-9]|&)?>{1,2}\s*\/dev\/null(?=$|[\s;|&)])/g, ' ');

if (touchesClone && MUTATING.test(writing)) {
  logEvent('bash-denied-clone-write', { command });
  deny('Blocked: clones are read-only for the analysis. Two agents reading a tree that one of them ' +
    'is mutating will read different bytes of the same file and produce contradictory profiles, and ' +
    'the profile would claim a commit that was never analysed. Re-clone with scripts/clone.mjs.');
}

// The run's own folder: its status, the tickets, the saved results. Copying something out of it, like the finished
// report, is the one thing a shell command has to do there.
const args = expanded.trim().split(/ +/).map((word) => word.replace(/^(["'])(.*)\1$/, '$2'));
const destination = args.at(-1);
const copiesOut = new RegExp(`^ *cp${PLAIN_WORDS} *$`).test(expanded) && !args.some((a) => /^(?:-\w*t|--t)/.test(a)) &&
  ![stateRoot(), cloneRoot(), OURS].some((root) => contains(root, resolve(cwd, destination)));
const touchesState = !ownScript && !copiesOut && reaches(stateRoot());
if (touchesState && MUTATING.test(writing)) {
  logEvent('bash-denied-state-write', { command });
  deny('Blocked: this folder holds the state of the check that is running, and only its own scripts write there. An ' +
    'edit by hand could mark work as done that was not. To take the report elsewhere, use one plain `cp` command.');
}

// Writes into system or user configuration paths, whichever shell form is used. The previous
// pattern required a leading space before the path, so `echo x >/etc/passwd` slipped through.
// Path prefixes that mean "not the user's project". ${HOME} is included because shell brace syntax
// writes a real file, and requiring a leading space before the path let `echo x >/etc/passwd` through.
const SYSTEM_WRITE = /(?:^|[\s"'`>|;&(])(?:~|\$HOME|\$\{HOME\}|\/etc|\/usr|\/bin|\/sbin|\/opt|\/private\/etc|\/var|\/root|\/Users)(?:\/|$)/;
const WRITE_VERB = /\b(?:rm|mv|cp|chmod|chown|ln|mkdir|tee|dd|install|touch|chmod)\b|(?:^|[\s])[>]\s*\S|(?:^|[\s])>>?\s*\S/;
if (!ownScript && SYSTEM_WRITE.test(command) && WRITE_VERB.test(writing)) {
  logEvent('bash-denied-system-write', { command });
  deny('Blocked: this writes to a system or user configuration path. Groundtruth clones and reads ' +
    'repositories; it has no reason to modify the user\'s machine, and an agent processing ' +
    'untrusted repositories is exactly who should not be able to.');
}

// Git operations against a clone. `git pull` there runs with the user's real Git identity on an
// untrusted remote, and `push`/`set-url` would point a clone at an attacker's server.
// Only a read-only subset of git is ever legitimate against a clone. The mutating verbs matter even
// more than push/pull: `git config core.pager` is arbitrary code execution, and `checkout`/`reset`/
// `clean` move the tree under the analyzers so two agents read different bytes of one file.
const GIT_READONLY = /^(?:log|show|rev-parse|ls-files|ls-tree|cat-file|describe|status|diff|blame|grep|shortlog|rev-list|for-each-ref|var|count-objects)$/;
// Every command in the line, not only the first: `git status && git push` used to pass on the strength of `status`.
for (const part of ownScript ? [] : command.split(/[;&|\n`(]+/)) {
  if (!/\bgit\b/.test(part) || !(touchesClone || touchesState || /\bpush\b|\bset-url\b/.test(command))) continue;
  // Skip global options and their arguments; `-C <path>` consumes the path, so the token after it
  // is not the subcommand.
  const tokens = part.split(/\s+/).filter(Boolean);
  let i = tokens.indexOf('git') + 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === '-C' || t === '--git-dir' || t === '--work-tree' || t === '-c') { i += 2; continue; }
    if (t.startsWith('-')) { i += 1; continue; }
    break;
  }
  const subcommand = tokens[i] || '';
  if (!GIT_READONLY.test(subcommand)) {
    logEvent('bash-denied-git', { command });
    deny('Blocked: use scripts/clone.mjs and scripts/drift.mjs for git operations. They clone shallow ' +
      'and read the remote with ls-remote, which needs no credentials — a `git pull` on an untrusted ' +
      'checkout runs with the user\'s real Git identity, and `git push` or `set-url` would redirect a ' +
      'clone to an attacker\'s server.');
  }
}

// Credentials in the environment, in case a future agent improvises a curl.
if (/\b(?:ANTHROPIC|OPENAI|GITHUB|GH|AWS|NPM)_[A-Z_]*(?:TOKEN|KEY|SECRET|PASSWORD)\b/.test(command)) {
  logEvent('bash-denied-env-secret', { command });
  deny('Blocked: this references an API token from the environment. Groundtruth must not transmit ' +
    'the user\'s credentials anywhere, including as part of a verification fetch.');
}

allow();