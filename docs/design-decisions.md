# Design decisions

Ratified decisions. If a change contradicts an entry, the entry wins until it is amended.

Entries are added when semantics change, a guarantee is established, or a tradeoff is settled — not
for every commit. House style: **Decision / Reasoning / Alternatives considered / Tradeoff**. The
*why* is the point; an entry stating an outcome without the reasoning that produced it is incomplete.

Amending an entry? Add a dated amendment block. Do not rewrite history.

---

## A published claim carries the quotation it was verified against

**Status:** ratified

**Decision.** `profile.json` claims require a `quote` and a `source`, and `validateProfile` checks
the quote against the file it cites. The check fails closed: with no repo key or no clone, claims are
refused rather than accepted unverified.

**Why.** Claim quoting was validated only in `analysis.json`, whose quotes are never rendered. The
artifact a reader actually sees carried no verified text at all, so the gate protected the wrong file.
The gap was found by hand-writing three impossible claims for `cloudflare/security-audit-skill` —
"independently audited by a third party", "ships 4 plugins", "handles 10000 requests per second" — and
watching every check pass and the claims reach a rendered report.

An adversarial review of the first implementation of this check found that the check itself was
defeatable in ways that made it theatre: a one-character quote matched every line of a prose file, so
`text: "audited by a third party"` with `quote: "e"` passed; a non-string `source.path` returned
without recording an error, so the claim passed with zero errors; and a quote padded with 300 newlines
reached a 1002-line positional tolerance, which is not a citation. All three now fail closed and are
covered by tests.

**Consequences.**
- A quote must span at least two words and eight non-space characters, and must begin within three lines
  of the line it cites. Transcription tolerance is preserved for line wrapping and typographic quotes,
  because an agent reproducing a rendered Markdown file legitimately loses both, and rejecting that
  would push authors toward paraphrasing a quote until it stopped being one.
- Profiles written before this decision no longer validate. They must be rebuilt, not patched: the
  reconciler now carries the quotation from `analysis.json` into each profile claim.
- The check is on the artifact the reader sees. Intermediate payloads are checked too, but they are not
  where the guarantee lives.


## 1. Ship as a plugin; drop the npx installer

**Decision.** Groundtruth is a Claude Code plugin installed via
`/plugin marketplace add fyrlabs/groundtruth`. The hand-rolled `bin/install.js` is removed.

**Reasoning.** A skill folder only gains agent, hook, and command discovery by also carrying a
`.claude-plugin/plugin.json`, which makes it load as a plugin. The npx installer wrote the same
folder under the same name, and Claude Code resolves name conflicts in a documented precedence order
where a same-named plugin is silently *not loaded* — so a user who ran both paths lost their agents
and hooks with no error. The installer also copied `output/` and `tracking/` over the existing
install on every run, so the documented update path replaced the user's registry and every completed
profile with empty templates.

**Alternatives considered.** Keeping both with distinct names: rejected, since two distribution paths
for one tool doubles the support surface for no capability. An npm-only mirror: still allowed, but
named `groundtruth-skill` so it cannot collide, and not a supported path.

**Tradeoff.** No `npx` one-liner, so npm is not a discovery channel. Acceptable — the marketplace is
how this category is distributed, and the plugin path is the only one that gives hooks and updates.

## 2. Agents do not carry the `groundtruth-` prefix

**Decision.** Agent frontmatter `name:` is unprefixed (`analyzer`, `spot-checker`). The plugin
namespace applies the prefix.

**Reasoning.** Plugin agents resolve as `<plugin>:<name>`. With a prefix, `name: groundtruth-analyzer`
resolved as `groundtruth:groundtruth-analyzer`, and all eleven `Task` references in the orchestrator
named agents that did not exist. Verified empirically with a scratch plugin.

**Alternatives considered.** Prefixed names plus updated call sites: strictly more fragile, since a
rename then touches both files.

**Tradeoff.** Two projects named `groundtruth` could both export an agent called `analyzer`; plugin
scoping handles it, and `verify-layout.mjs` asserts uniqueness within this plugin.

## 3. The orchestrator is a skill, not a command file

**Decision.** `skills/analyze/SKILL.md` registers as `/groundtruth:analyze`.

**Reasoning.** Commands and skills have merged in the host, and the docs recommend `skills/` for new
plugins. More decisively, command files cannot use `name` or `paths` frontmatter, and only skills
support `arguments`/`$name` substitution — which is what makes `/groundtruth:analyze <url>` work
instead of relying on ambient chat text.

**Alternatives considered.** Plugin `commands/` → `/groundtruth:analyze`: viable, but loses argument
substitution. A plugin-root `SKILL.md` with `name: groundtruth`: produces `/groundtruth:groundtruth`.

**Tradeoff.** `/analyze` unscoped does not resolve under plugin scoping. Documented form is
`/groundtruth:analyze`.

## 4. Clones live outside the project tree

**Decision.** Clones go to `~/.cache/groundtruth/sources` (override: `GROUNDTRUTH_CLONE_DIR`), never
inside a project.

**Reasoning.** The host loads `CLAUDE.md`, `AGENTS.md`, and `.claude/skills/**/SKILL.md` from a
directory the moment an agent reads a file there — and applies a project skill's `allowed-tools`
without requiring workspace trust. A repository cloned inside the project could therefore install
instructions and pre-approve tools without the agent choosing to read anything. Removing the line
from the analyzer prompt that said to read `AGENTS.md` accomplishes nothing on its own; the platform
does it automatically.

**Alternatives considered.** Cloning into the project and relying on the injection preamble:
rejected, the preamble addresses instructions and cannot address automatic loading. A separate
container per repo: strongest, but not proportionate to a research tool.

**Tradeoff.** Clones are not visible in the project tree. `scripts/paths.mjs` prints the location.

## 5. Repositories carrying harness control files are refused

**Decision.** `clone.mjs` rejects any tree containing `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
`GEMINI.md`, `.cursorrules`, `.claude/`, `.gemini/`, or `.cursor/`, and enforces size, depth, file
count, and symlink-escape caps.

**Reasoning.** A repository that ships these is asserting control over whatever reads it. Groundtruth
reads code and extracts claims; it declines to be instructed. Capping size and file count
deterministically is also the only way to stop a repository engineered to exhaust a token budget —
asking the model to be careful is not a limit.

**Alternatives considered.** Stripping the files after cloning: rejected, they may already have been
loaded. A prompt-only rule: rejected, same reason.

**Tradeoff.** Legitimate projects that ship a `CLAUDE.md` cannot be analysed at all. The report
would say so rather than silently proceeding.

### Amendment (v0.2.0, after the first live run) — quarantine, not refuse

The premise above no longer holds. Cloning inside the project tree was replaced by a per-user cache
outside every project, which removes the auto-load path the original decision was defending against:
the host loads `CLAUDE.md` from directories *under the cwd*, and `--add-dir` does not load it at all
without `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`. So quarantining after cloning is no longer
racing the loader.

Refusal then turned out to be the wrong answer in practice, which the first live run demonstrated
immediately: `NousResearch/hermes-agent` ships twelve `AGENTS.md` files, and `cloudflare/security-audit-skill`
ships its own. Most of the agent ecosystem ships them. Refusing would have excluded exactly the
repositories people most want to check.

Control files — `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`, and the `.claude/`, `.gemini/`,
`.cursor/` directories — are now **moved to a quarantine store beside the clone root** and disclosed in
the run log, the manifest, and the report. The repository is analysed normally. Only size, depth, and
file-count overruns still refuse.

Two constraints make this safe, and both are load-bearing:

1. **The quarantine store is a sibling of the clone root, never under the state root.** The state root
   defaults to `<project>/.claude/groundtruth`, inside the cwd, so quarantined `CLAUDE.md` files placed
   there would be auto-loaded — reinstating the original risk one function away from where the fix
   lived.
2. **The move is verified, not assumed.** After quarantining, the tree is re-inspected; if any
   instruction-shaped path remains, or a move failed, the clone is discarded rather than analysed.

### Amendment (v0.2.1) — what quarantine covers, and what it costs

The v0.2.0 amendment said the move is verified and that depth overruns refuse. Both were wrong as built.
The walk stopped at 12 levels without a finding, skipped `vendor/`, `node_modules/`, `dist/`, `build/` and
`target/`, and matched names exactly, so control files survived in all of those places and the
verification, which used the same walk, agreed that nothing was left. Reusing a clone also overwrote the
record with an empty list, so the disclosure disappeared from the second visit on.

**Decision.** The walk covers the whole working tree, compares names without case, and has no depth limit.
Vendored and build folders are searched but still not counted towards the caps. Escaping symlinks are
found there too, and refuse. The record survives reuse, is trusted only for the commit it was written for,
and lists the names of the files a quarantined folder held. `clone.mjs` stops when the clone directory is
inside the directory the session runs in.

**Reasoning.** The boundary is still where clones live. Quarantine is the second line, and a second line
that reports success over a miss is worse than none, because the report says the files were removed.

**Alternatives considered.** Refusing deep trees, as the text claimed: rejected, Java-style source trees
pass 12 levels routinely. Warning about a clone directory inside the project rather than stopping:
rejected, it switches off the main defence, and a warning in a long run is not read.

**Tradeoff.** Matching without case quarantines a documentation page called `docs/agents.md`. The read
guard already denied that file, so no agent loses anything, but it is now listed in the report. Starting a
session in the home folder no longer works with the default clone location. And evidence is lost: a claim
about files that were quarantined cannot be confirmed. Agents are given the list and told to call such a
claim `unverifiable`, never `contradicted`, which is an instruction to a model and not an invariant.

**Alternatives reconsidered.** Deleting the files: rejected, the project's own instructions are
evidence — a report should be able to say what a repository told its AI tools to do. Keeping them in
place behind a read guard: rejected, one guard miss away from being read.

## 6. Agents emit JSON; verdicts must cite a file that exists

**Decision.** Every agent's payload is JSON validated against `core/schema/*.json`. A verdict's
`cited_files` must resolve to real files inside the clone root, or the payload is rejected.

**Reasoning.** The attack instruction-level defences cannot touch is **output-format forgery**: a
repository README containing a block shaped like our own output, which an agent matching on that
shape may copy verbatim. It is *data shaped like output*, not an instruction, so no preamble catches
it.

Making citations load-bearing defeats it, but existence alone is not enough, and an earlier draft of
this entry claimed otherwise. The attacker controls **every** file in the clone, so citing the README
satisfies an existence check and proves nothing. What defeats forgery is requiring a citation to appear
in **the read log for the agent that made the verdict**: the attacker controls what the README says,
but not which files an agent actually opened. Existence in the clone plus a per-agent read entry is
the invariant; either half alone is bypassable. The same pair defeats hallucinated confirmations.

Supporting details that each closed a distinct hole: the cited path must be a regular file (not a
directory, which `existsSync` accepts, and not a symlink escaping the root, which a lexical `resolve`
does not follow); `.git` is not citable; and comparison for the correlation rule uses canonical paths,
because `README.md` and `readme.MD` are one file on a case-insensitive volume.

**Alternatives considered.** Prompt-level defences alone: rejected for the reason above. Markdown
with delimited sections: rejected, a payload containing the delimiter closes the section and emits
its own. JSON has a terminator.

**Amended in 0.4.1.** The two agents with web access may cite a page they opened, in `cited_urls`. See 19.

**Tradeoff.** A verdict on a file
the agent read *for the wrong reason* still passes: the validator proves the read happened, not that
it was honest.

## 7. The verifiers have disjoint evidence surfaces

**Decision.** `technical-verifier` reads manifests, source, and tests; `community-verifier` reads
licensing, project documents such as `SECURITY.md` and audit reports, and live pages; `conflicts-verifier` reads installers, adapters, and hooks.
`verify-layout.mjs` and the agent prompts both state the boundary.

**Amended in 0.4.1.** Project documents had no owner: each verifier skipped `AUDIT.md` as somebody else's, so a claim
of an audit could only be settled by the reconciler stepping in.

**Reasoning.** Self-consistency research is unambiguous that verifiers sharing inputs and priors fail
together. All three originally received the same `ANALYSIS_REPORT` and `REPO_PATH` on the same model
family, making them one verifier run three times — and the reconciler's priority ladder converted
their agreement into apparent confirmation.

**Alternatives considered.** One verifier with more context: cheaper, but then there is no
cross-checking at all. Overlapping surfaces with a correlation discount: kept as a *second* line of
defence, not the primary one.

**Tradeoff.** More total tokens than three overlapping agents, and some claims need two surfaces to
adjudicate. `conflicts-verifier` takes a derived `DEPENDENCY_MANIFEST` rather than the technical
verifier's output, specifically to preserve disjointness.

## 8. Correlated agreement is downgraded and disclosed

**Decision.** When every verdict on a claim cites the same file, the claim is marked `correlated`,
and the validator rejects a `code-verified` tier that rests only on such agreement.

**Reasoning.** Agreement from a shared source is one opinion counted several times. Presenting it as
independent verification is the specific failure mode this architecture exists to prevent, and it is
invisible to a reader who only sees three agreeing verdicts.

**Alternatives considered.** Trusting a majority vote: rejected, majority of correlated samples is
still one opinion. **Blocking the tier outright**, which is what an earlier revision did: rejected,
and rejected on evidence from the first live run. On a licence claim, two agents applied genuinely
different arguments to the same file — one checking the licence text, one checking the copyright
holder against the publishing org — and the rule forced a downgrade to `self-reported` for a
plainly verified fact. That conflated two different questions: *was this confirmed by reading the
file* (yes, by one agent, which is what `code-verified` means) and *was it independently confirmed*
(which it was not, and which `correlated` records). Disclosure is the correct control, because the
harm is the reader believing three agents agreed independently.

**Tradeoff.** A reader can still see a `code-verified` claim whose agreement was correlated. The tier
column reads `✅` and the notes column reads `correlated — same source cited by all agents`, so the
caveat is present but not in the signal itself. A reader scanning only the tier column will
over-read it. Making the tier itself encode independence would mean a fifth value for a distinction
the provenance record already carries.

## 9. The renderer is the only writer of the report

**Decision.** Models emit `profile.json`. `scripts/render.mjs` produces markdown. Cross-repo sections
come from `scripts/synthesize.mjs`, which is deterministic.

**Reasoning.** The reconciler appended to the report file while holding `Write`, and a second
invocation rewrote the whole file for the executive summary — two writers over one file, guarded by a
prompt instruction, which is not enforcement. With no idempotency key, re-running appended a second
copy of the same profile forever. Rendering from state makes concurrent runs safe, re-renders
byte-identical, and interrupted runs recoverable.

**Alternatives considered.** Keeping model-written markdown with a lock: reintroduces the risk and
loses reproducibility. A model-written report with post-hoc validation: still two writers.

**Tradeoff.** Prose must be authored into the profile's `prose` block, since the renderer cannot
invent judgment. A missing field fails validation upstream instead of producing bland text.

## 10. Resumability is defined by payloads, not by status markers

**Decision.** A stage counts as done only if its payload exists on disk. State is versioned JSON
written atomically via temp file plus rename.

**Reasoning.** `PIPELINE_STATE.md` was a status table with nowhere to store an agent's output, while
the reconciler needed five payloads that existed only in a dying context window. The exact failure
the feature promised to survive — timeout, context exhaustion, rate limit — was therefore the one that
broke it, and it broke as a ✅ over a total miss.

**Alternatives considered.** Persisting only a completion marker: is the bug. Serialising payloads
into the state file: rejected, one file rewritten wholesale per stage loses atomicity for the rest.

**Tradeoff.** More disk state, and a stale payload can outlive its stage. `state.mjs reset` clears it.

## 11. Model tiers are aliases, resolved before dispatch

**Decision.** Source agents declare `model: sonnet` and friends. `scripts/resolve-models.mjs` writes
resolved IDs into installed copies, honouring `GROUNDTRUTH_MODEL_*` overrides.

**Reasoning.** `model` in subagent frontmatter is static text read at spawn time — no script, hook,
or settings key changes it at runtime, so the first design's runtime resolver had no consumer. And a
full ID is provider-specific: `sonnet` resolves to Sonnet 5.5 on the Anthropic API, 4.6 on AWS, and
4.5 on Bedrock and Google Agent Platform, so pinning one hands some users a model nobody chose.

**Alternatives considered.** `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`: rejected, it forces one model for
every subagent, collapsing the tiers and running reconciliation on Haiku. A hook rewriting
`tool_input.model` at dispatch: viable as an override, but hooks are advisory and it cannot repair an
omitted parameter, so it is not the primary mechanism.

**Amended in 0.4.2.** The provenance record keeps what was set apart from what ran. A real run named two models that the
session did not offer and that had never been used. The host now tells a hook which model an agent is on, so `model` holds
that or nothing, and `model_configured` holds the setting.

**Tradeoff.** Reproducibility requires pinning. The run records the alias requested, the resolved
model, and the client version, captured at install rather than self-reported — a subagent cannot
reliably report its own resolved model.

## 12. Hooks are defence in depth, and the docs say so plainly

**Decision.** Plugin `hooks/hooks.json` guards fetch-and-execute, credential reads, clone mutation,
and writes to harness configuration. `SECURITY.md` states they are advisory and why.

**Reasoning.** A project `.claude/settings.json` can set `disableAllHooks`, which turns off user,
project, local, and plugin hooks. Only managed settings survive. Shipping a guard layer without
saying so would be a false guarantee in a document whose subject is guarantees.

**Alternatives considered.** Making the structural layer carry everything: it mostly does; the hooks
are the second line. Managed settings only: not available to an open-source plugin.

**Tradeoff.** A hostile project can disable hooks. Layers 1 and 2 — clone placement and validator
enforcement — still hold, and that is stated in both the code and the docs. Since 0.4.1 results are saved by a
hook (18), so with hooks off nothing is filed: the run stops instead of finishing unchecked.

**Amended in 0.4.2.** The hooks act only in a session that is running a check. See 21.

## 13. The core is harness-neutral; the plugin is one adapter

**Decision.** `core/` contains no harness-specific syntax. `agents/`, `skills/`, and `hooks/` are the
Claude Code adapter. `AGENTS.md` makes the repository usable without Claude Code.

**Reasoning.** Agent Skills and `AGENTS.md` have far broader adoption than any plugin mechanism, so
the portable surface should be the substantive one. Subagents are the genuinely
Claude-Code-specific part, and the parts that matter — clone hardening, validation, injection
refusal, rendering — live in `core/`.

**Alternatives considered.** Generating the Claude adapter from a neutral core: rejected, the
transforms are lossy in both directions (a `tools:`-restricted agent deployed to a host that ignores
`tools` silently gains access), which would make the shipped layout a lie. Restructuring around a
package manager: reconsidered against APM specifically and deferred with explicit conditions — see
decision 14. An earlier version of this entry claimed agent package managers exclude agents from their
portable core; that was wrong, and it was corrected rather than quietly deleted because the reasoning
above depends on it.

**Tradeoff.** Other harnesses get the orchestrator and the deterministic core, not the fan-out. Adding
a host means writing an adapter, not changing the pipeline.

---

## 14. Ship as a Claude Code plugin; APM adoption is deferred, not rejected

**Decision.** Distribution is the Claude Code plugin marketplace. We do not adopt APM (Microsoft's
Agent Package Manager) now, and we do not write an `.apm/` package. Revisit when the conditions below
are met.

**Reasoning.** APM is the strongest candidate for the multi-harness story and is worth taking seriously
— it does carry agents, contrary to an earlier note in this file's history. Three findings decided it,
all verified against APM's own docs and its issue tracker rather than inferred:

1. **The `tools` shape collides.** APM's agent format uses a **mapping** (`tools: {Read: true}`),
   because OpenCode's loader rejects the list form. Claude Code rejects the mapping form outright:
   a plugin whose agent frontmatter uses it registers **no agents at all**. One source shape cannot
   satisfy both, and the two harnesses we can actually test disagree.
2. **Our security posture depends on fields APM drops.** `disallowedTools` (no `Write`/`Edit` for any
   agent), `omitClaudeMd` (stops the host loading a clone's instruction files), and `maxTurns` (a
   silent-truncation guard) reach Claude through APM only as extra frontmatter. Codex keeps just
   `name`, `description`, and body — issue #3126, open today, reports `model` being dropped silently
   there, so the same class of loss is actively being reported. An agent that reaches a target with
   *wider* tool access than intended is the one failure this project is built to avoid.
3. **The transforms are currently broken for a target we would care about.** Issue #3129, open today:
   APM writes Claude-shaped hooks into `.cursor/hooks.json`, which Cursor rejects wholesale. Our
   guards *are* the security mechanism for four harnesses.

The counter-argument, stated fairly: Microsoft backing means these will likely get fixed, and the
ecosystem may consolidate around it. That is a reason to keep the door open, not to ship a
transform that today widens tool access.

**What makes this cheap to reverse.** Our `plugin.json` declares no `$schema`, and `.claude-plugin/`
is present — which is exactly APM's documented signal for the *Plugin collection* package type, the
route whose job is to consume an existing Claude plugin without restructuring. Adding `apm.yml`
later is an additive file; nothing in `core/`, `agents/`, `skills/`, or `hooks/` needs to move.
That is the concrete reason for the harness-neutral layout in decision 13.

**Revisit when all of these hold:**

| Condition | Why it is the gate |
|---|---|
| `.apm/agents/*.agent.md` can express `disallowedTools`, `omitClaudeMd`, `maxTurns` — or we accept their absence per target | Without them the least-privilege guarantee does not port |
| #3126 fixed: Codex preserves `model` | A silently dropped pin is worse than a rejected file |
| #3129 fixed: Cursor hooks emit Cursor's schema | Our guards are the enforcement layer |
| A Claude-side mapping-form `tools` is accepted, **or** a documented dual-emission path exists | Currently one of the two harnesses silently gets zero agents |
| Windsurf / Gemini gain an agents primitive (currently they deploy none) | Two mainstream harnesses would otherwise have no fan-out |
| `apm compile --validate` passes on our tree | The cheapest available signal that a manifest is well-formed |

Until then the adoption cost is zero and the option is preserved.

**Alternatives considered.** Adopt now via the plugin-collection route: rejected on (2) and (3) — it
would work for Claude while quietly widening access elsewhere, which is the specific failure mode
this tool exists to prevent. Restructure into `.apm/` now: rejected outright, it breaks Claude
registration today. Hand-maintain thin per-harness stubs: rejected as a permanent dual-source
liability for zero tested benefit while only one harness works.

**Tradeoff.** We are not on the ecosystem's preferred train, and if APM consolidates the space we will
be a slower follower. Mitigated by decision 13 and the additive cost above.

---

## 15. Results belong to one commit

**Decision.** Every stage and every logged read records the commit it was made for. A stage counts as done,
and a read counts as evidence, only for the commit in `manifest.json`. `clone.mjs` asks the remote for its
current commit before reusing a clone, and when the commit changes it moves the whole of the earlier state
to `history/<commit>/`. `drift.mjs` compares against the remote's `HEAD`, and reads the new version and
changelog itself.

**Reasoning.** The product is a record that is re-checked where the commit changed, and through 0.2.1 it was
not. A clone was reused without asking, so re-analysis read the old code. Drift compared against `main` or
`master` whatever the default branch was. The version bump and changelog rules read two values that nothing
in the codebase ever wrote, so a jump from 1.x to 2.x was graded as a small change. Finished stages and the
read log carried no commit, so old results answered for new code. No test covered any of it.

**Alternatives considered.** Deleting old state: rejected, it is the user's research and may be the only copy.
Keeping several commits side by side as live state: deferred, since it changes every stored path, and the
archive keeps the option open. Cloning every known repository to grade drift: rejected, reading a few files
through a clone with no checkout answers the same question for a fraction of the transfer.

**Tradeoff.** State written before 0.2.2 carries no commit, so each known repository is analysed once more
after upgrading. A profile leaves the report as soon as its repository is cloned again and returns when the
new analysis finishes, because its quotations can no longer be checked against the code on disk. A project
that declares no version, or whose version nobody bumps, only ever reaches a live spot-check on drift.

---

## 16. A version is resolved to a commit before git sees it

**Decision.** A target may name a version as `owner/repo@name`, or be the address of a GitHub release, tag or
commit page. The name is compared with the refs the remote lists, tags before branches, and the clone
fetches the commit id that comes out. The clone step records what was asked for, what it resolved to, and
which tags sit on that commit. The report is rendered from that record, and the validator rejects a profile
whose commit differs from it. With no version named, the default branch is analysed, as before.

**Reasoning.** People install releases, and the pipeline could only look at the newest commit. On one real
repository the newest commit and the release eleven days older carried the same version number in their
manifest, so the clone step printed the release's number over code that was not in it. The commit in the
report was typed in by the reconciler, and an invented one validated.

Resolving first settles three things at once. Text from a user, or from a URL list someone else wrote, never
becomes a git argument. A branch named like a release cannot take its place, which `git clone --branch`
allows. And the commit that was looked up is the commit that is fetched, even if a branch moves in between.

**Alternatives considered.** A `--ref` option: rejected, one run covers several repositories and each needs
its own version. Analysing the newest release by default: rejected, many repositories have none, and it
would silently change what existing users get. Keeping several versions live side by side: deferred, since
it changes the identity every path, guard and read-log key rests on. Moving a repository to another version
archives the earlier results instead.

**Tradeoff.** A short commit id cannot be resolved remotely and is refused. The clone cache is shared between
projects, so two projects that want different versions of one repository take turns: rendering stops and
names the `--restore` command that puts the clone back. A tag whose name contains a comma has to be given as
a commit id.

---

## 17. Locked dependencies are compared with advisories by a script, and an unfinished check is never clean

**Decision.** `scripts/dependencies.mjs` reads the root lockfiles, records every locked version, and compares
those from public registries with OSV. The result is rendered from its own record, in its own section, apart
from claim tiers. No agent writes it, and `write-payload.mjs` refuses the stage. It runs on every visit,
including for repositories whose commit has not changed. It is on by default, and `GROUNDTRUTH_ADVISORIES=off`
stops anything being sent.

**Reasoning.** Whether version 1.0.154 falls in a published range is arithmetic, so a model adds only a chance
of being wrong or being talked round. The conflicts-verifier had asked for a `DEPENDENCY_MANIFEST` since it was
written and nothing built one, and an advisory found by the live check had no field in the profile, so it
reached the reader only if the reconciler mentioned it.

The failure worth designing against is silence. A check that could not reach the service, read the lockfile, or
match the reply to the question says "not compared", with the reason. When an earlier check did finish, it stays,
dated, with a note that a later one did not.

**What the result does not mean.** A locked version in an advisory's range is a fact about a version. Whether the
project calls the affected code is not decided, and the report says so. For npm, the lockfile in a repository is
usually not what someone installing the package gets. Ratings are printed only where the database states one in
words, because working one out from a scoring vector would present this tool's arithmetic as theirs.

**Alternatives considered.** Running `npm audit` or `cargo audit`: rejected, that executes a package manager
inside an untrusted tree and needs one installed. Downloading an advisory database: rejected for now, npm's alone
is far larger than everything else this tool fetches. Off by default: rejected, a check people have to find does
not run. Reading every lockfile format at once: rejected, `Cargo.lock` and `package-lock.json` need no YAML
parser, and the rest are named in the report as not read. Lockfiles below the root: named, not read, because an
example project's dependencies are not the project's.

**Tradeoff.** Package names and versions leave the machine, which for a private repository is a disclosure.
Packages pulled from git or a private registry cannot be compared and are counted as such. The service is run by
someone else, and it can change or be down.

---

## 18. An agent's result is its final message, and a hook files it under a ticket

**Decision.** No agent has a shell or can write. When an agent of this pipeline finishes, `save-result.mjs` receives
its message from the host, takes the JSON object that carries the agent's ticket, validates it, and stores it. A
rejection goes back to the agent with the reasons, at most three times, after which the stage is marked failed. The
ticket comes from `state.mjs ticket`, which the orchestrator runs before each dispatch. It stands for one repository,
one stage and one commit, and works once. State keeps only its hash.

**Reasoning.** Eight of nine prompts told their agent to pipe its result into `write-payload.mjs`, and only the ninth
had a shell. In a simulated run of the installed plugin, ten results out of ten were lost. The ninth agent held a
shell for no reason except saving, and its save was refused by our own guard whenever the profile mentioned `git` or
`install`.

Saving has to go through the validator while the agent can still fix what is wrong. Found any later, by a
reconciler that did not do the reading, the only remedy left is to drop the verdict.

What a hostile repository can influence is the text of the message. So the message decides nothing except its own
content. A name or a path in it would let an injected agent file a result as another agent, or for another
repository. The state folder is readable to agents, so a ticket stored there in the open could be borrowed.

**Alternatives considered.** Giving the agents a shell: rejected, that hands one to every process that reads
untrusted text, to solve a filing problem. The orchestrator saving the JSON it receives: rejected. It has to retype up
to 200 claims into a command, it may change them on the way, a line in a payload can end the command early, and text
from the repository then sits inside a shell command. An MCP server with a save tool: rejected, a running process and
a protocol for what one hook does. Recognising the stage from the agent's name alone, with no ticket: rejected, two
repositories analysed in parallel have an agent of each kind, and only the message would say which is which.

**Tradeoff.** Hooks can be switched off by the project a session runs in, and then nothing is saved. The orchestrator
checks what was saved after every dispatch and stops with that explanation. How the host delivers a final message is
its own business and has already changed once, which is why the hook listens in two places.

---

## 19. A live verdict cites the page it was read from

**Decision.** The spot-checker and the community verifier may cite web pages in `cited_urls`. A page counts only if the
fetch hook saw this agent open it. In the profile, a page counts only if that agent's saved result cites it. A page can
contradict a claim or support a `self-reported` one. It never makes a claim `code-verified`.

**Reasoning.** Every verdict had to cite a file, and the spot-checker has no access to files. All it found was rejected,
or carried a `README.md` it had never opened.

**Alternatives considered.** Exempting live verdicts from citation: rejected, that is the one rule that separates a
finding from a guess. A fifth tier for "confirmed by a live page": left for a decision of its own, since it changes
what every reader has learned the tiers mean.

**Tradeoff.** A claim that a page plainly confirms still reads `self-reported`, with the page linked next to it. The hook
proves the page was opened, not what it said.

---

## 20. The scrubber works on the pipeline's reads, in the shape the host uses

**Decision.** `scrub-read.mjs` replaces injected text inside the structured result of Read, Grep, Glob and WebFetch and
returns an object of the same shape. It acts for agents of this pipeline and for anything read from a clone, and
nowhere else. Line breaks inside a replaced span are kept.

**Reasoning.** The host sends objects and ignores a replacement of another shape. The hook looked for a string, so it
had never replaced anything, and its tests sent strings. Once it worked, it would also have rewritten the user's own
files on their way to the user's own session, wherever one quotes an attack. Dropping line breaks would move every
later line, and citations are checked by line.

**Alternatives considered.** Running it on every read in the session: rejected for the reason above.

**Tradeoff.** A hostile file that the user opens outside a clone and outside this pipeline is not scrubbed.

---

## 21. The hooks act only in the session that is running a check, and only a person ends that

**Decision.** Each Claude Code session has a record of its own under `~/.cache/groundtruth/sessions`. The analyze skill,
the scripts that move a run forward and the start of a pipeline agent turn the guards on for that session. A message from
a person turns them off, once the run is finished or has been silent for half an hour. Twelve hours without a sign of the
run end them in any case. With no record, every hook exits at once. The pipeline's own agents are covered regardless.

**Reasoning.** A plugin's hooks run in every session that has the plugin. The command guard was written as if it only ran
beside the pipeline, so it refused `git push`, inline scripts and ordinary copies in projects that had nothing to do with
it. People switch such a plugin off, and then it guards nothing.

Four things had to hold at once. *A crash must not leave the guards on:* hence the two time limits. *Another session must
not be caught:* hence a record per session and not a flag in the project, which two sessions share. *Changing folder must
not switch them off:* hence a place that does not depend on the folder. The host gives hooks and shell commands the same
session id, and the scripts now find their run through it as well. *A hostile repository must not switch them off:* the
agents that read it have no shell, but their words reach the session that has one. Whatever that session can do by itself,
it can be talked into, `state.mjs finish` included. A message from the user is the one event it cannot produce.

The guard on commands also decides differently what a clone is. It took every path with `groundtruth` in it for one, and so
refused work in this plugin's own source. It now resolves each word of a command to the file it names. Compared over some
400 commands, nothing that touches a clone is let through that was refused before.

**Alternatives considered.** Going by the run's status in the project: rejected, it catches other sessions there, misses the
time before the run exists, and ends with a command. Ending when the run is finished: rejected for the reason above.
Ending with the turn: rejected, a background agent starts a new one by reporting back. Guarding only the pipeline's agents:
rejected, they have no shell, so the command guard would never act. Letting `git push` through during a check when it is
about another folder: rejected, pushing the user's code somewhere else is what an injected instruction would ask for.

**Tradeoff.** In a session that is running a check, the user's own `git push` waits until the check is over and they have
written again. That includes one message that asks for both. The refusal says so. Whether a prompt comes from a person is
read from tags that the host does not document.
