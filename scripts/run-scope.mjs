#!/usr/bin/env node
// Keeps the record of whether this session is running a check. Every other hook goes by it.
//
//   PreToolUse on Skill   Claude opens the analyze skill
//   UserPromptSubmit      the user types it, or writes anything else
//   SubagentStart         an agent of this pipeline starts, whoever started it
//
// The scripts that move a run forward note it too (guardThisSession in core/lib/state.mjs). This hook covers the time
// before the first of them, and a host that does not tell shell commands which session they belong to.

import { isPipelineAgent } from '../core/lib/agents.mjs';
import { stateRoot } from '../core/lib/paths.mjs';
import { guardSession, personWrote } from '../core/lib/session.mjs';
import { allow, readStdin } from './hook-lib.mjs';

const payload = await readStdin();
if (payload.session_id) process.env.CLAUDE_CODE_SESSION_ID = String(payload.session_id);

// The name the host gives this plugin's skill. A bare `analyze` can be somebody else's.
const SKILL = 'groundtruth:analyze';
// At the start of a line: asking what the command does is not running it.
const TYPED = new RegExp(`^[ \\t]*/${SKILL}(?![\\w-])`, 'm');
// The host also sends this event when an agent reports back or another session writes, and that text may come from a
// repository. It must not count as the user having spoken.
const NOT_A_PERSON = /<(?:task-notification|cross-session-message|teammate-message|agent-message)\b/;

const prompt = String(payload.prompt ?? '');
if (payload.hook_event_name === 'SubagentStart' && isPipelineAgent(payload.agent_type)) {
  guardSession({ root: stateRoot() });
} else if (payload.tool_name === 'Skill' && Object.values(payload.tool_input ?? {}).some((v) => String(v).replace(/^\//, '') === SKILL)) {
  guardSession({ root: stateRoot(), run: true });
} else if (payload.hook_event_name === 'UserPromptSubmit') {
  if (TYPED.test(prompt)) guardSession({ root: stateRoot(), run: true });
  else if (!NOT_A_PERSON.test(prompt)) personWrote();
}
allow();
