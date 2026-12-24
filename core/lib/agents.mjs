// Which agent fills which stage. One table, because the names meet in four places: the host reports them to
// the hooks, the read log stores them, a verdict carries one, and the profile repeats it. They used to be
// spelled independently and never matched in an installed plugin.

export const AGENT_STAGES = {
  analyzer: 'analysis',
  'technical-verifier': 'technical',
  'community-verifier': 'community',
  'conflicts-verifier': 'conflicts',
  'spot-checker': 'spotcheck',
  'meta-reconciler': 'profile',
  'drift-checker': 'drift',
  discovery: 'discovery',
  triage: 'triage',
};

export const STAGE_AGENTS = Object.fromEntries(Object.entries(AGENT_STAGES).map(([agent, stage]) => [stage, agent]));

// These belong to a run, not to a repository, so there is no clone to check them against.
export const RUN_STAGES = ['discovery', 'triage'];

// Who may stand behind a verdict in a profile. The analyzer lists claims and never judges one.
export const JUDGES = ['technical-verifier', 'community-verifier', 'conflicts-verifier', 'spot-checker', 'meta-reconciler'];

// Judges that can open a web page, and may therefore cite one.
export const WEB_JUDGES = ['community-verifier', 'spot-checker'];

const PLUGIN_PREFIX = 'groundtruth:';

// A plugin's agent reaches the hooks as `groundtruth:technical-verifier`, while the prompts, the read log and
// the profile say `technical-verifier`.
export function agentName(type) {
  const name = String(type ?? '');
  return name.startsWith(PLUGIN_PREFIX) ? name.slice(PLUGIN_PREFIX.length) : name;
}

// Only the host sets this value, so it is what says a call came from this pipeline and not from the user's
// own work in the same session.
export function isPipelineAgent(type) {
  return typeof type === 'string' && type.startsWith(PLUGIN_PREFIX) && Object.hasOwn(AGENT_STAGES, agentName(type));
}
