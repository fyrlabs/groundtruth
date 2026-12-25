#!/usr/bin/env node
// Save what an agent of this pipeline concluded. The only way an agent's result reaches state.
//
// The agents have no shell and no write tool. They were told to run a script none of them could run, so in an
// installed plugin every result was lost. Now the result is their final message, and the host shows that
// message to this hook in one of two places:
//
//   - PreToolUse on SubagentHandback, when the host has agents deliver their report through that tool, which
//     it does in auto mode. The report is `tool_input.message`.
//   - SubagentStop otherwise. The report is `last_assistant_message`. It also fires after a hand-back, with a
//     closing remark in place of the report, and that is not a second result.
//
// A rejection goes back to the agent with the validator's reasons while it still has its reading in context.

import { AGENT_STAGES, agentName, isPipelineAgent } from '../core/lib/agents.mjs';
import { receiveResult } from '../core/lib/results.mjs';
import { readSession } from '../core/lib/session.mjs';
import { allow, block, deny, enter, logEvent } from './hook-lib.mjs';

const payload = await enter();
const handback = payload.tool_name === 'SubagentHandback';
if (!isPipelineAgent(payload.agent_type) || !(handback || payload.hook_event_name === 'SubagentStop')) allow();

const message = handback ? payload.tool_input?.message : payload.last_assistant_message;
let outcome;
try {
  outcome = receiveResult(message, {
    agentType: payload.agent_type, agentId: payload.agent_id, model: payload.model,
    // Whether this session is running the check, or only an agent that someone started by hand.
    expected: Boolean(readSession()?.run),
  });
} catch (error) {
  // Our own failure, not the agent's. Asking it to try again would not help, and the stage stays unsaved, which
  // is what the orchestrator checks for.
  logEvent('result-not-saved', { agent: agentName(payload.agent_type), error: String(error.message) });
  allow();
}

if (outcome.status !== 'ignored') {
  logEvent(`result-${outcome.status}`, { agent: agentName(payload.agent_type), key: outcome.key, stage: outcome.stage, errors: outcome.errors });
}
if (outcome.status !== 'rejected') allow();

const reason = `Your ${AGENT_STAGES[agentName(payload.agent_type)]} result was not saved:\n` +
  `${outcome.errors.map((e) => `  - ${e}`).join('\n')}\n\n` +
  'Correct this and send the whole JSON object again as your final message, with the same ticket. If a file or ' +
  'page you cite was not read, read it or drop the citation. Do not change a finding to make it pass. If you ' +
  'cannot produce a valid result, send {"ticket": "<the ticket>", "failed": "<why>"}.';
if (handback) deny(reason);
block(reason);
