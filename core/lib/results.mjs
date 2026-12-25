// How an agent's result gets from its final message into state.
//
// No agent can write a file. A hook hands the message to this module, which decides where it goes and whether
// it is accepted. Everything a hostile repository can influence is inside the message, so nothing in the
// message chooses a destination: the stage and the repository come from a ticket the orchestrator took out
// before it started the agent, and the agent's name comes from the host.
//
// A hijacked agent knows one ticket, its own. The worst it can do with it is file a bad result for the
// repository it was reading, under its own name, which is what it could always do.

import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { AGENT_STAGES, RUN_STAGES, STAGE_AGENTS, agentName } from './agents.mjs';
import { stateRoot } from './paths.mjs';
import { loadState, logError, readJson, readManifest, setRepoStage, withLock, writeJson, writeResult } from './state.mjs';
import { validateStage } from './validate.mjs';

// The host passes a rejection back to the agent up to three times before it stops asking.
export const MAX_REJECTIONS = 3;
const MAX_ERRORS = 25;

const digest = (value) => createHash('sha256').update(String(value)).digest('hex');
const ticketFile = (ticket) => join(stateRoot(), 'tickets', `${digest(ticket)}.json`);
const seatFile = (agentId) => join(stateRoot(), 'tickets', `agent-${digest(agentId)}.json`);

// One result, for one stage of one repository at one commit. Only its hash is stored: agents can read the
// state folder, and a readable ticket would let one agent file a result as if for another repository.
export function issueTicket(key, stage) {
  if (!Object.hasOwn(STAGE_AGENTS, stage)) throw new Error(`no agent fills the stage "${stage}". Known: ${Object.keys(STAGE_AGENTS).join(', ')}`);
  let sha = null;
  if (!RUN_STAGES.includes(stage)) {
    sha = readManifest(key)?.sha ?? null;
    if (!sha) throw new Error(`no clone is recorded for ${key}, so there is nothing to file a result for`);
  }
  const ticket = randomBytes(16).toString('hex');
  writeJson(ticketFile(ticket), { key, stage, sha, used: false, issued_at: new Date().toISOString() });
  return ticket;
}

// The JSON objects in a message that carry a ticket. Agents wrap their JSON in a fence or add a sentence
// around it often enough that insisting on bare JSON would throw away good work. A block forged by a
// repository and copied by the agent is not picked up, because it cannot contain the ticket.
export function ticketed(message) {
  const text = String(message ?? '').trim();
  const sources = [text, ...[...text.matchAll(/^```[a-z]*\s*\n([\s\S]*?)\n```\s*$/gm)].map((m) => m[1])];
  if (text.includes('{')) sources.push(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  const found = new Map();
  for (const source of sources) {
    try {
      const value = JSON.parse(source);
      if (value && !Array.isArray(value) && typeof value.ticket === 'string') found.set(JSON.stringify(value), value);
    } catch { /* not JSON */ }
  }
  return [...found.values()];
}

const openTicket = (value) => {
  const record = readJson(ticketFile(value.ticket), null);
  return record && !record.used ? record : null;
};

// Returns { status, errors? } where status is saved, rejected (the agent may correct it), failed (it may not
// any more), needs-approval, or ignored (nothing here is ours to keep).
export function receiveResult(message, { agentType, agentId, model = null, expected = true }) {
  const agent = agentName(agentType);
  const seatPath = seatFile(agentId || `${agent}:${digest(message)}`);
  const seat = readJson(seatPath, { rejections: 0, closed: false });
  const results = ticketed(message);
  const open = results.filter(openTicket);

  // The host reports the end of an agent again after its result was delivered. That is not a second result.
  if (seat.closed && !open.length) return { status: 'ignored' };
  // Nor is anything owed by an agent started outside a run, also when another session has one in this project.
  if (!results.length && (!expected || ['IDLE', 'COMPLETE'].includes(loadState().status))) return { status: 'ignored' };

  const close = () => writeJson(seatPath, { ...seat, closed: true });
  const reject = (errors, record = null) => {
    const shown = errors.slice(0, MAX_ERRORS);
    if (errors.length > shown.length) shown.push(`and ${errors.length - shown.length} more`);
    if (seat.rejections < MAX_REJECTIONS) {
      writeJson(seatPath, { ...seat, closed: false, rejections: seat.rejections + 1 });
      return { status: 'rejected', errors: shown };
    }
    close();
    const why = shown.slice(0, 5).join('; ');
    if (record && !RUN_STAGES.includes(record.stage)) setRepoStage(record.key, record.stage, 'failed', why);
    logError(record?.key ?? null, record?.stage ?? AGENT_STAGES[agent], why);
    return { status: 'failed', errors: shown };
  };

  if (!results.length) return reject(['no JSON object with a "ticket" field was found in the message']);
  if (open.length > 1) return reject(['more than one result in the message: send exactly one JSON object']);
  if (!open.length) return reject(['the ticket is unknown or already used: copy the TICKET value from your task exactly']);

  const [{ ticket, ...payload }] = open;
  const record = openTicket({ ticket });
  const { key, stage } = record;
  if (STAGE_AGENTS[stage] !== agent) return reject([`this ticket is for the ${STAGE_AGENTS[stage]}, not for the ${agent}`]);
  if (!RUN_STAGES.includes(stage) && readManifest(key)?.sha !== record.sha) {
    return reject([`${key} is no longer at the commit this task was about, so the result cannot be filed`], record);
  }

  const settle = (status, value, detail) => {
    writeJson(ticketFile(ticket), { ...record, used: true, used_at: new Date().toISOString() });
    close();
    if (!RUN_STAGES.includes(stage)) setRepoStage(key, stage, value, detail);
    if (value === 'failed') logError(key, stage, detail);
    return { status, key, stage };
  };
  if (typeof payload.failed === 'string') return settle('failed', 'failed', payload.failed.slice(0, 500));
  if (stage === 'profile' && payload.human_approval_required) {
    return settle('needs-approval', 'needs-approval', JSON.stringify(payload.human_approval_required).slice(0, 1000));
  }

  const checked = validateStage(stage, payload, { key, agent, agentId });
  if (!checked.ok) return reject(checked.errors, record);

  return withLock(() => {
    writeResult(key, stage, payload, { ranOn: model });
    writeJson(ticketFile(ticket), { ...record, used: true, used_at: new Date().toISOString() });
    close();
    return { status: 'saved', key, stage };
  });
}

