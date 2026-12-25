# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.2] — 2026-12-25

The guards no longer get in the way of other work. The first run of the plugin itself, on 24 December, finished and saved every result. It also showed that the command guard refused `git push` in any session that had the plugin, whether or not anything was being checked.

### Fixed

- **The hooks do nothing unless a check is running in that session.** This goes for the command, read and write guards, the scrubber, the logs and the hook that saves results. Other sessions are not affected, in the same project either.
- **Work in a folder that happens to be called `groundtruth` is not mistaken for work in a clone.** Neither is a search that ends in `2>/dev/null`. The finished report can be copied out with `cp`.
- **Changing folder no longer loses the run.** The scripts looked for it in the folder the shell was in and reported that no clone was recorded.
- **The event log says what happened.** Each entry held the letters of a folder path in place of the command, the agent and the reason. Values that look like tokens are left out.
- **A verifier cannot open another agent's saved results.** One searched the results folder in the first real run and saw another's verdict, while the report says their evidence does not overlap.
- **A page that did not load cannot be cited.** Pages that answered with an error counted as opened.
- **The provenance record no longer names a model that was only asked for.** `model` is what Claude Code reported the agent ran on, or `null`. What was set is in `model_configured`.

### Changed

- **When the guards stop.** They cover the session from the moment you give the command. They stop with the first message you send after the check is finished, or after half an hour in which nothing happened in it. `state.mjs finish` alone is not enough, because the session that runs it has read what the agents wrote about a repository nobody vetted. Until then your own `git push` is refused in that session, and the refusal says why.
- **A refused command says that a check is running** and when that ends.

### Security

- **`git status && git push` is refused during a check.** Only the first git command of a line was looked at.
- **During a check, the run's own record cannot be edited**, and a command is judged by the folder it runs in as well as by its text. `cd` into a clone followed by `rm` in the next command was not noticed.

## [0.4.1] — 2026-12-24

The first version that should be able to finish a run as an installed plugin. In 0.4.0 and before, four separate faults each stopped it. They were found by playing the agents through a wrapper that calls the real scripts and hooks. A run of the plugin itself has still not been done.

### Fixed

- **Agents can save their results.** Eight of nine were told to run a script and had no shell to run it in. A hook now takes an agent's final message, checks it, and files it. A result that fails the check goes back to the agent with the reasons.
- **Hooks and scripts use the same folder.** The record of which files an agent read was written where the validator never looked.
- **Agent names match.** Claude Code calls a plugin's agent `groundtruth:technical-verifier`. The validator expected the short name, and no prompt said which names to use.
- **The command guard no longer refuses the pipeline's own commands** for a word in an address, such as `install` or `.git`.
- **Text aimed at an AI agent is now replaced before the agent sees it.** The hook waited for plain text and Claude Code sends structured results, so in a real session it had never done anything. It now also covers Grep, Glob and fetched pages. It leaves your own files alone.
- **Live findings are kept.** The live check has no access to files, and every verdict had to cite one. It can cite the pages it opened instead, and the report links them. A page never makes a claim `code-verified`.
- **Audit reports, security policies and similar documents have an owner.** Every verifier used to skip them as somebody else's.
- **Every verifier is told the four tiers.** Three were not, and one made up its own.
- **Discovery mode can save its results**, and results from the drift agent are no longer refused for having the shape its prompt asks for.
- **Claims no verifier judged are counted.** The validator refused them, so the report always said 0.
- **`validate-payload.mjs` checks verifier results.** It passed anything.
- **A run that was started and not approved says so when resumed**, instead of "Complete".
- **The provenance record names the model each agent was asked to run on.** The models were recorded before the run began, and starting it erased them.
- **The report's own words.** The summary printed "undefined" and left out the claims that rest on the project's word. A repository with injected text was said to be quarantined and barred from `code-verified`, which is not what the code does. A shared source could be printed in lower case, or as a path on your own machine if your home folder's name has capitals.

### Changed

- **No agent holds a shell.** One did, only to save.
- **A speed or throughput figure that only a run could settle is `unverifiable`.** The documents disagreed on this.
- **With hooks switched off, a run stops and says why.** Results are saved by a hook.
- **`write-profile.mjs` is gone.** `write-payload.mjs profile <owner.repo>` does the same.

## [0.4.0] — 2026-12-24

The report now says which locked dependencies are listed in a published security advisory.

### Added

- **A dependency check**, run by a script with no model involved. It reads `Cargo.lock` and `package-lock.json` (or `npm-shrinkwrap.json`) at the root of the repository, compares every version from a public registry with [osv.dev](https://osv.dev), and prints what is listed: vulnerabilities, malicious packages, and notices such as "unmaintained", with the version that fixes each one.
- **It says what it could not compare.** Packages from git, local folders and other registries are counted, and lockfiles in other formats are named. When the check cannot finish, the report says it was not checked and why. It never prints a clean result for a check that did not happen.
- **It runs on every visit**, also when the repository has not changed, because new advisories are published for old code.
- **`GROUNDTRUTH_ADVISORIES=off`** sends nothing. By default, the names and versions of locked public packages are sent to osv.dev. The repository's name is not.
- **Advisories about the project itself appear in the report.** The live check looked for them, and the profile had nowhere to put them.

### Changed

- **The conflicts-verifier receives the dependency list its instructions asked for.** Nothing built it before.
- **The optional guardrails allow `api.osv.dev`.** If you applied them earlier, run `node scripts/install-guardrails.mjs` again, or the check will report that it could not reach the service.

## [0.3.0] — 2026-12-24

You can check the version you would install, and the report says which one it looked at.

### Added

- **`owner/repo@version`.** `/groundtruth:analyze https://github.com/owner/repo@v1.2.3` analyses that tag. A branch or a full commit id works the same way, and so does the address of a GitHub release, tag or commit page. Without a version, the newest commit on the default branch is analysed, as before.
- **The report says which version was analysed**, and says so plainly when the commit is not a tagged release. Two commits can carry the same version number in their manifest, so that number alone reads as "the release was checked" when it was not.
- **A warning when a tag moves or disappears** after it was analysed. A release that changes after publication is a finding about the project.
- **`clone.mjs --restore <owner.repo>`** puts a clone back at the commit its results describe. Clones are shared between projects, so one project can move another's. Rendering now stops and names this command instead of reporting that every quotation is missing.

### Changed

- **The commit and version in the report, `llms.txt` and the provenance record come from the clone step.** They were typed in by a model. The validator now rejects a profile whose commit is not the one that was cloned.
- **A clone is no longer refused because another version of the repository was.** A refusal is remembered for the commit it was about.
- **Clones fetch one commit by its id.** Your personal git hooks do not run on it, and Git LFS files are not downloaded.
- **The clone step prints which version it fetched** instead of the version number in the project's manifest.

### Security

- **A branch cannot stand in for a release.** When a tag and a branch share a name, the tag is used and the output says so. Git's own `clone --branch` picks the branch.
- **A version name never becomes a git argument.** It is compared with the names the remote lists, and git is given the commit id.

## [0.2.2] — 2026-12-24

The registry is meant to re-check a repository when its code changes. It did not. This release makes repeat visits work, and adds the tests that would have caught it.

### Fixed

- **Cloning a repository that has moved fetches the new code.** The existing clone was reused without asking GitHub, so analysing a repository again because it had changed read the commit from before the change. If GitHub cannot be reached the clone is still used, and the output says that nobody checked.
- **Drift is measured against the default branch.** It was measured against `main`, then `master`, then whichever branch or tag sorted first, so a repository that develops on another branch was reported as changed on every run.
- **A major or minor release triggers a full re-analysis.** The rule read a version that nothing ever recorded, so a jump from 1.0.0 to 2.0.0 was graded as a small change and got a spot-check only. The same was true of breaking changelog entries.
- **Old results no longer answer for new code.** Finished stages and the log of files each agent read carried no commit. They do now, and neither counts for a different one.

### Changed

- **When a repository's commit changes, its earlier results are moved to `history/<commit>/`** in the state directory. Nothing is deleted.
- **Each known repository is analysed once more after upgrading**, because results written by earlier versions do not say which commit they describe.
- **`state.mjs progress` prints the completed stages** as well as the raw records, and `state.mjs show` reports only stages that are complete for the current commit.

### Security

- **The drift check takes a repository's address from the clone step.** It used the one in the profile, which is written by a model that has just read the repository, and passed it to git as given.

## [0.2.1] — 2026-12-24

The documentation said a repository shipping `CLAUDE.md` or `AGENTS.md` is refused. Since 0.2.0 those files are quarantined and the repository is analysed. This release corrects every place that said otherwise, and closes the holes that would have made the corrected text untrue as well.

### Fixed

- **Control files are quarantined wherever they are.** Files inside `vendor/`, `node_modules/`, `dist/`, `build/` and `target/`, files nested more than 12 folders deep, and files under another capitalisation such as `claude.md` stayed in the working copy without a word. On a Mac's default volume, `claude.md` is the same file as `CLAUDE.md`.
- **The quarantine record survives a repeat visit.** Reusing a clone overwrote the record with an empty list, so a report rendered after the second visit no longer said that anything had been removed, and the visit after that cloned the repository again for no reason.
- **A true claim about quarantined files is no longer at risk of being called false.** A repository that says it ships three skills, and keeps them in `.claude/skills/`, had none left to count. The record now lists what a quarantined folder held, the agents receive it, and they are told to call such a claim `unverifiable`.
- **`README.md`, `SECURITY.md`, `EVALUATION.md`, the orchestrator and the report's own methodology text describe quarantine**, and a layout check fails if one of them goes back to promising refusal.

### Security

- **Cloning stops if the clone directory is inside the directory the session runs in.** That placement is what keeps a repository's instruction files from being loaded, and `GROUNDTRUTH_CLONE_DIR` could undo it silently. Starting a session in your home folder now stops too, because the default clone location is under it: start in a project folder, or set `GROUNDTRUTH_CLONE_DIR`.
- **A symlink that leaves the clone from inside a vendored or build folder is refused.** The walk never looked there.

### Added

- **`state.mjs manifest <owner.repo>`** prints the commit that was cloned and what quarantine removed.

## [0.2.0] — 2026-10-06

First release. The pipeline clones a repository and adjudicates the claims that repository makes about itself against its implementation code, so every verdict carries an evidence tier and a file citation, and anything no verifier could settle is counted rather than dropped.

### Added

- **Claim quotations are verified against the file they cite.** Every published claim now carries the verbatim text it was judged on and the file and line it came from, and that text must actually occur there, within three lines of the line it cites. Before this, a claim's evidence was prose the validator could only check for shape, so a plausible invented quotation passed and reached the report. Line wrapping and typographic quotes are tolerated, because an agent reproducing a rendered Markdown file legitimately loses both.
- **A cited quotation is checked on the profile, not on an intermediate payload.** The profile is the artifact a reader sees, so that is where the check lives.
- **Failures are recorded rather than skipped.** Verification refuses a payload when it cannot run — no repo key, no clone, a non-string path — instead of accepting it unverified.
- **`report.provenance.json` in W3C PROV-O shape**, so every evidence tier can be audited mechanically rather than trusted. Contradicted claims are recorded as `invalidated`.
- **`llms.txt`** alongside the report, for tools that read documentation rather than prose.
- **Releases publish from CI.** Pushing a GitHub release publishes the package with npm provenance attached, so the tarball is attributable to the workflow run that built it. A failed publish is re-runnable without burning a version number, and a version already on the registry is skipped rather than treated as an error.
- **`scripts/install-guardrails.mjs`** for the permission and sandbox settings a plugin cannot ship itself.
- **`config/models.json`** with three model tiers and environment overrides, so a run can be moved between models without editing any agent.
- **`AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/design-decisions.md`, `.github/RELEASE_CHECKLIST.md`, `.github/RELEASE_TEMPLATE.md` and a pull request template.**

### Changed

- **Licensed under Apache-2.0.** `LICENSE` and `NOTICE` ship with the package. Apache-2.0 grants an explicit patent licence, which MIT does not.
- **Clone reuse now requires an intact working tree.** A resolvable `HEAD` was previously treated as proof that a checkout was complete, so an interrupted clone could be analysed as if it were the whole repository. Reuse now compares the files git knows about against the files on disk, less the ones quarantine deliberately removed.
- **Debris at a clone path no longer blocks a clone permanently.** A leftover directory without a `.git` made every later run fail with git refusing a non-empty destination, then write a refusal marker that nothing could clear. Clones are derived from a URL, so an unusable directory at the target is discarded first.
- **`scripts/install-guardrails.mjs --print` no longer writes**, so the settings can be inspected before they are applied.
- **Reports disclose quarantined control files.** A repository that ships its own agent instruction files has them counted and named in the report, having been moved out of the clone before analysis and never read as instruction.

### Fixed

- **Reads inside a clone are logged.** The read hook returned early unless `GROUNDTRUTH_REPO_KEY` was set, and nothing in the orchestrator or any agent ever set it, so no read was ever recorded. The read log was therefore never created, and every verdict citing a file was rejected — the pipeline could not run to completion at all. The repository key is now derived from the path being read, so a run covering several repositories keeps them separate. Found by running the plugin end to end against a real repository.
- **The profile schema and the profile validator agree.** The validator requires a quoted claim to carry the file and line it came from, while the schema forbade any field it did not list, so a profile the validator accepted could be rejected by the schema. Both now declare `source`, and an invariant asserts the two cannot drift apart again.
- **CI now runs.** An invalid workflow file meant GitHub created a run with zero jobs on every push, so no test had ever executed in CI while every local gate passed. A malformed `run:` value is now rejected before it can reach `.github/workflows/`.
- **A payload written outside the state directory is no longer possible.** The write gate's `--file` argument doubled as an output path, so a profile could be written where no resume could find it, and the run reported success.
- **A finished repository is recognised as finished.** The resumable stage list named the reconcile stage differently from every write path, so nothing ever wrote it and every resume redid the most expensive stage in the pipeline.
- **A partly-cloned repository is detected and re-cloned** rather than analysed as complete.
- **Repository instruction files are quarantined rather than obeyed**, including `.claude/`, and the report discloses what was quarantined.
- **Claims citing one file on behalf of several agents must disclose it.** Agreement between agents that read the same file carries no independent weight and is now marked as correlated.
- **A verdict may only cite a file the agent that made it actually read**, and the read log must exist: an absent log fails closed instead of passing.

### Security

- Repositories are treated as hostile input throughout. Clones and quarantined control files live outside any project directory, so nothing a repository ships can be loaded as project configuration.
- No agent holds `Write` or `Edit`; all nine write through a gate that validates before accepting.
- The renderer is the only writer of the report, so two writers cannot produce a corrupted file.
- Zero runtime dependencies, deliberately. This tool reads untrusted repositories and hands the results to models, so its own supply chain is a first-order risk.
- A published package cannot execute anything on install: no `bin`, no `postinstall`, no install script. The previous package published under `@sathvikc` is deprecated.

### Removed

- **The npm installer.** The previous package published under `@sathvikc` rewrote the user's registry configuration on install and added tracking files. That package is deprecated. Install the plugin from the marketplace instead:

```
/plugin marketplace add fyrlabs/groundtruth
/plugin install groundtruth@fyrlabs
```

### Notes

- This package is published for inspection and CI. It is not an installer.
- `@sathvikc/groundtruth@0.1.0` was published under MIT and is deprecated. MIT is irrevocable, so those who installed it keep those rights permanently.
