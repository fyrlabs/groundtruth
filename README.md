# Groundtruth

Code-grounded research profiles for GitHub repositories.

Point it at a repository. It clones the repo, enumerates every specific claim the project makes
about itself, and adjudicates each one against the implementation — counting the files rather than
trusting the stated number, resolving "supports X" to the code that implements it, and checking the
licence file rather than the badge.

Every claim in the output carries a tier, a file citation, and — when no verifier could settle it —
an explicit note that nobody did.

## What it actually does

```
/groundtruth:analyze https://github.com/owner/repo [more URLs…]
/groundtruth:analyze https://github.com/owner/repo@v1.2.3   # a tag, a branch, or a full commit id
/groundtruth:analyze /path/to/urls.txt     # one URL per line, # comments allowed
/groundtruth:analyze                        # discovery mode: find candidates in your domain
```

For each repository:

| Stage | What it does |
|---|---|
| **Clone** | Shallow, outside your project, read-only. `CLAUDE.md`, `AGENTS.md` and similar files are quarantined and listed in the report. |
| **Analyze** | Reads the code to enumerate specific, checkable claims with exact quotes and `file:line`. |
| **Verify** | Three agents in parallel, each with a **disjoint** evidence surface. |
| **Dependencies** | A script compares the locked versions in `Cargo.lock` and `package-lock.json` with published security advisories. |
| **Spot-check** | Live stats, advisories about the project itself, deprecation, successor projects. |
| **Reconcile** | Resolves contradictions, assigns tiers, writes `profile.json`. |
| **Render** | A script turns state into the report. No model writes the report. |

**Check the version you would install.** Without `@version`, the newest commit on the default branch is
analysed, and the report says when that is not a tagged release. A GitHub release or tag page address works
too. The version and commit in the report come from the clone step, never from a model.

Re-running resumes from disk. A completed repository is re-analysed only when its default branch has moved
and the change is a major or minor version or a new breaking entry in the changelog. A smaller change gets
a live spot-check, and the profile keeps naming the commit it describes. When a repository is analysed
again, the earlier results move to `history/<commit>/` beside the new ones. A tag is expected never to
change, so one that does gets a warning of its own.

## The tiers

| Tier | Meaning |
|---|---|
| ✅ `code-verified` | Confirmed by reading implementation code, manifests, or tests in that repository |
| ⚠️ `self-reported` | Documented but unconfirmed — code neither confirms nor denies |
| ❌ `contradicted` | Directly contradicted by code or an authoritative external source |
| 🔍 `unverifiable` | Needs live execution, credentials, or data unavailable at analysis time |

Three properties make these worth more than the symbols suggest:

**A verdict must cite a file that agent actually read.** The validator rejects the payload
otherwise. An agent cannot cite a file it did not open, and a hostile repository cannot forge a
verdict because it controls the one file a verdict cannot legitimately cite as evidence.

**Correlated agreement is discounted.** If every agent cited the *same* file, the claim is marked
`correlated` and their agreement carries no independent weight. Three agents reading one README are
one opinion counted three times. This is why the verifiers are given non-overlapping evidence
surfaces in the first place — agents sharing inputs fail together.

**Uncovered claims are counted, not dropped.** Every profile reports how many claims no verifier
could reach. A report that quietly omits what it could not check is indistinguishable from one that
found nothing wrong.

## Security

Groundtruth reads repositories it does not control and hands the results to language models, so the
input is hostile by default. Four layers, in the order of what they actually buy:

1. **Structure** — clones live outside the project tree, and cloning into the project is refused.
   Files that instruct an AI agent are moved out of the working copy before anything reads it. Clones
   are read-only, and no agent holds `Write`, `Edit` or a shell. This is the real boundary, and no settings
   file can switch it off.
2. **Validation** — agents emit JSON, never markdown, and may cite only files and pages they opened. This defeats
   output-format forgery, which no instruction-level defence can touch: a README containing a block
   shaped like Groundtruth's own output is *data shaped like output*, not an instruction.
3. **Hooks** — guards block fetch-and-execute, credential reads, clone mutation, and writes to
   harness configuration including Groundtruth's own installed copy. Another one replaces text aimed at
   an AI agent before the agent sees it, and another checks and saves each agent's result. They act only in a
   session that is running a check, and leave every other session alone.
4. **Optional guardrails** — `node scripts/install-guardrails.mjs` writes permission deny rules and
   sandbox settings that a plugin is not permitted to ship.

**Hooks are advisory.** A `.claude/settings.json` in your working directory can set
`disableAllHooks` and turn them off, which is exactly why the structural layer carries the guarantee.
Results are saved by a hook as well, so with hooks off a run stops and says so instead of finishing with
nothing behind it.

**During a check, the guards cover your whole session, your own commands included.** `git push`, `node -e` and
shell writes to `~` are refused until the check is finished and you have sent another message. The
session that runs the check also reads what the agents say about the repository, so finishing is not enough by
itself: a hostile repository could talk it into that. To go on working meanwhile, use a second session. If you
drop a check half-way, say so, or leave it: after half an hour without activity your next message ends it too.

[SECURITY.md](SECURITY.md) states the threat model and, just as importantly, what is **not**
defended — including that `WebFetch` exfiltration cannot be contained by any shipped configuration.

## Install

```bash
/plugin marketplace add fyrlabs/groundtruth
/plugin install groundtruth@fyrlabs
```

Or while working on it:

```bash
claude --plugin-dir /path/to/groundtruth
```

There are no runtime dependencies and no install script. The npm package exists for inspection and
CI, not as an installer.

## Output

| File | What it is |
|---|---|
| `groundtruth-report.md` | The readable profile, per repo plus comparison and methodology |
| `report.provenance.json` | PROV-O record: every claim, its citations, the agents that adjudicated it, contradictions marked `invalidated` |
| `llms.txt` | The same facts in the format agents expect to consume |

All three land under `.claude/groundtruth/output/` in your project. They contain no local paths, so
you can commit one, share it, or drop it into a review.

State — clones, payloads, registry, run history — lives under `.claude/groundtruth/` and is
git-ignored. Override the location with `GROUNDTRUTH_STATE_DIR`; clones move independently via
`GROUNDTRUTH_CLONE_DIR`, because they must never sit inside a project tree. That includes running from
your home folder, which contains the default location: start in a project folder, or point
`GROUNDTRUTH_CLONE_DIR` outside.

## Configuration

**Advisory check.** The names and versions of locked packages from public registries are sent to
[osv.dev](https://osv.dev), a public advisory database. Nothing else is: not the repository's name, not
packages from git, other registries or local folders. For a private repository, the list itself may be
something you want to keep to yourself. `GROUNDTRUTH_ADVISORIES=off` keeps the check on your machine and
the report says it did not run. Behind a proxy, set `NODE_USE_ENV_PROXY=1` so Node uses `HTTPS_PROXY`
(Node 22.21 or later).

Models are yours to choose. Three tiers, resolved at the start of every run and passed to each agent on
dispatch — which is the only mechanism that works, because `model:` in an agent file is static text read
at spawn time and no script or settings key can change it.

| Tier | Used by | Default |
|---|---|---|
| `fast` | discovery, triage, drift-check, spot-check | `haiku` |
| `medium` | analyzer, the three verifiers | `sonnet` |
| `strong` | meta-reconciler | `opus` |

```bash
# Override one tier, or all three
GROUNDTRUTH_MODEL_STRONG=sonnet npm run verify   # cheaper reconciliation
GROUNDTRUTH_MODEL_FAST=inherit                    # follow whatever the session is using
/model opus                                       # or just set it for the session
```

Or edit `config/models.json` to change the shipped defaults.

Every knob accepts a **full model ID** as well as an alias. Aliases are the default because they
follow your provider's current recommendation and resolve differently per provider — `sonnet` is
Sonnet 5.5 on the Anthropic API, 4.6 on Claude Platform on AWS, and 4.5 on Bedrock, so a pinned ID
would hand some users a model nobody chose and would go stale silently. Pin one when you want
reproducibility over currency.

Your session can run an agent on another model than the one you set, when it does not offer that one.
`report.provenance.json` therefore holds both: `model` is what Claude Code reported the agent ran on, and
`model_configured` is what was set. Claude Code reports it from version 2.1.345. Before that, `model` is `null`.
Nothing is backfilled with a guess.

Check what a run would use:

```bash
node scripts/resolve-models.mjs --json     # resolved tiers, and whether each is a default or yours
```

## Development

```bash
npm run verify        # layout invariants, frontmatter lint, tests
npm test              # tests only
npm run verify:layout # the invariants that catch distribution mistakes
```

`verify-layout.mjs` is the file that matters most. This project shipped for its entire first version
with nine agents and one command that no harness could discover, because nothing checked layout. The
invariants now cover that, plus: agent names that would resolve double-prefixed under plugin
scoping, `SKILL.md` without frontmatter, a `package.json` `files` allowlist that would ship a plugin
without its manifest, tools named in a prompt but not granted, `Write` or a shell granted to any agent, and an agent whose
result has nowhere to go.

## Multi-harness support

The substance is harness-neutral: `core/` (path resolution, clone hardening, validation, injection
detection, rendering) has no harness-specific syntax, and the agent prompts are plain markdown. The
Claude Code plugin is one adapter, and the primary one.

`AGENTS.md` at the root is read by a wide range of coding agents, so this repository is usable
without Claude Code installed. `skills/analyze/SKILL.md` already follows the portable Agent Skills
layout and is consumable by other hosts that read it.

Subagents are Claude Code specific. A host without subagents gets the orchestrator and the
deterministic core — clones, quarantine, validation, rendering — which is where the security
guarantees and the tier enforcement live. Porting the fan-out means writing an adapter, not changing
the pipeline.

## Related work, and how this differs

- **[Repomix](https://github.com/yamadashy/repomix)**, **[Gitingest](https://github.com/coderamp-labs/gitingest)**,
  **[DeepWiki](https://github.com/AsyncFuncAI/deepwiki-open)** — get a repository's *content* into a
  model. Deterministic and fast. They extract; Groundtruth adjudicates.
- **[Surface](https://github.com/Connorrmcd6/surface)** — keeps one repository's docs from going
  stale via tree-sitter symbol fingerprints, enforced in CI. The better answer for that problem; our
  drift check is a commit-SHA comparison in the same spirit.
- **[sahanaa0420/groundtruth](https://github.com/sahanaa0420/groundtruth)** — a research-sourcing
  discipline for Claude Code: primary sources, traceable claims, and a fan-out of `research-leg`
  subagents. It ships an `EVALUATION.md` reporting a null result, which is a better habit than most.
  It verifies *general research*, not third-party repositories.
- **[vnmoorthy/groundtruth](https://github.com/vnmoorthy/groundtruth)** — a Stop hook that refuses to
  let the agent end a turn on an untested completion claim, tuned against a 1,272-turn corpus. It
  audits the agent's *own* behaviour.

Both constrain what an agent may assert about itself. Neither clones a third-party repository and
adjudicates that repository's claims. That is the difference, and it is the reason neither of them
needs a validator, a clone step, or a provenance graph.

## Honest limitations

- **Benchmarks are not reproduced.** A speed or throughput figure that only a run could settle is
  `unverifiable`, whether or not the project ships its benchmark.
- **Live data decays.** Stars, commit dates, and issue counts are point-in-time; each carries an
  observation date for that reason.
- **Authenticated sources are invisible.** Private registries and paywalled advisories are
  `unverifiable`.
- **Agent judgement can still be wrong.** The validator proves a verdict cites a real file the agent
  read. It cannot prove the agent read it for the right reason. That is why the provenance record is
  published alongside the report.
- **The dependency check reads two lockfile formats, at the root only.** `Cargo.lock` and
  `package-lock.json` (or `npm-shrinkwrap.json`). Others are named in the report as not read. A listing
  means a locked version is in an advisory's range, not that the project uses the affected part.
- **Coverage is not exhaustive.** Claim extraction is a model's judgement about what is checkable.
  A repo that documents less gets a shorter list.
- **`WebFetch` is not sandboxed.** The sandbox network allowlist covers sandboxed commands only.

## License

[Apache-2.0](LICENSE)