'use strict';

// Request-local presentation. It does not narrow the execution host used by
// contracts or the native tool list inherited by interior workers.
const CONTRACT_TOOLS = Object.freeze([
  'fleet.work', 'fleet.contract.options', 'fleet.contract.review', 'fleet.contract.library', 'fleet.contract.submit', 'fleet.contract.inspect',
  'fleet.contract.answer', 'fleet.contract.amend', 'fleet.contract.cancel', 'fleet.contract.determinacy',
]);
const V6_CONTRACT_TOOLS = Object.freeze(['fleet.contract.resume', 'fleet.contract.events', 'fleet.contract.assess']);
// Every ordinary V6 lead receives the same mediated read surface. Native
// shell, writes, account custody and worker lifecycle remain unadvertised.
const V6_READ_TOOLS = Object.freeze(['host.read_file', 'host.list_dir']);
const GRAPH_TOOLS = Object.freeze(['fleet.graph.submit', 'fleet.graph.inspect', 'fleet.graph.cancel']);
function leadToolNames({ generation, admin = false, linkedWorker = false } = {}) {
  return generation >= 5 && !admin && !linkedWorker ? [...CONTRACT_TOOLS, ...(generation >= 6 ? [...V6_CONTRACT_TOOLS,...GRAPH_TOOLS,...V6_READ_TOOLS] : [])] : undefined;
}
function validateAdmin(generation, admin) {
  if (admin && generation < 5) throw Object.assign(new Error('--admin applies only to Fleet V5/V6 lead connections.'), { code: 'FLEET_ADMIN_INVALID' });
}
module.exports = { CONTRACT_TOOLS, V6_CONTRACT_TOOLS, GRAPH_TOOLS, V6_READ_TOOLS, leadToolNames, validateAdmin };
