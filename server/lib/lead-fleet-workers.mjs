/**
 * Fleet jobs that a lead sent out itself, as rows of its Workers page.
 *
 * A lead that calls fleet_contract_submit starts workers inside the Fleet hub. TEHarness did not know them, so a lead with
 * twenty working agents looked idle. The hub's own records say what each job is and how it stands; they are only read here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const SUBMIT = /fleet[_.]contract[_.]submit/;
const CONTRACT_ID = /contractId\\?"\s*:\s*\\?"(fc_[0-9a-f]{32})/;
const JOB_NAME = /idempotencyKey\\?"\s*:\s*\\?"([A-Za-z0-9._:-]{1,160})/;
const KEPT_CONTRACTS = 400;
const SHOWN_FINISHED = 40;
const RECENT_MS = 24 * 60 * 60 * 1000;
export const FLEET_ROW_PREFIX = 'fleet-';

/** The contract that a finished tool call submitted, or null. */
export function submittedContract(event) {
  if (!event || event.status === 'running' || typeof event.output !== 'string') return null;
  if (!SUBMIT.test(`${event.name || ''} ${event.input || ''}`)) return null;
  const id = CONTRACT_ID.exec(event.output)?.[1];
  if (!id) return null;
  return { id, name: JOB_NAME.exec(`${event.output} ${event.input || ''}`)?.[1] || null };
}

// A reply keeps its last tool calls only. What a dropped call submitted is remembered with the list it was dropped from.
const droppedCalls = new WeakMap();
export function noteDroppedToolEvent(list, event) {
  const contract = submittedContract(event);
  if (!contract) return;
  if (!droppedCalls.has(list)) droppedCalls.set(list, []);
  droppedCalls.get(list).push(contract);
}

function collectSubmitted(lead) {
  const known = new Map((Array.isArray(lead.fleetContracts) ? lead.fleetContracts : []).map((row) => [row.id, row]));
  const before = known.size;
  for (const message of (lead.messages || []).slice(-12)) {
    const events = message?.toolEvents;
    if (!Array.isArray(events)) continue;
    for (const row of [...(droppedCalls.get(events) || []), ...events.map(submittedContract)]) {
      if (row && !known.has(row.id)) known.set(row.id, row);
    }
  }
  if (known.size !== before) lead.fleetContracts = [...known.values()].slice(-KEPT_CONTRACTS);
  return known;
}

// A local model's Fleet connection carries its lead's id (fleetConnectionName in mcp-tool-client.mjs), and Fleet keeps that name with each job.
const leadOfConnection = (createdBy) => /^[a-z0-9]+-(lead-[0-9a-z]+)(?:-\d+)?$/.exec(String(createdBy || ''))?.[1] || null;

export function fleetRowState({ lane, nodeState, turnStatus, itemStatus = null, hasReport = null, itemReason = null }) {
  const failure = lane.lastFailure?.reason || lane.reason || '';
  const cleanItemStatus = typeof itemStatus === 'string' ? itemStatus.toLowerCase() : null;
  if (lane.state === 'running') {
    if (['failed', 'stopped'].includes(nodeState)) return { status: 'failed', error: 'The worker ended early. Fleet holds the job until its lead continues it.' };
    return { status: nodeState === 'running' ? 'running' : 'queued' };
  }
  if (lane.state === 'idle') {
    if (cleanItemStatus === 'held' || (cleanItemStatus && cleanItemStatus !== 'done' && hasReport === false)) {
      return { status: 'stopped', error: itemReason || lane.reason || 'The worker held the task without finishing.' };
    }
    return { status: 'done' };
  }
  if (lane.state === 'closed') {
    if (cleanItemStatus === 'held' || (cleanItemStatus && cleanItemStatus !== 'done')) {
      return { status: 'stopped', error: itemReason || lane.reason || null };
    }
    if (cleanItemStatus === 'done') return { status: 'done' };
    if (hasReport === false || /^closed by\b/i.test(String(lane.reason || '').trim())) {
      return { status: 'stopped', error: itemReason || lane.reason || null };
    }
    return turnStatus === 'completed' ? { status: 'done' } : { status: 'stopped', error: lane.reason || null };
  }
  if (lane.state === 'paused') return { status: 'failed', error: String(failure).replace(/^.*?Cause:\s*/s, '').slice(0, 240) || 'The worker stopped before it was finished.' };
  return { status: 'queued' };
}

export function createLeadFleetWorkers({ stateRoot, treeKey = 'teaa', getLeads, now = Date.now, onChange = () => {} }) {
  const treeFile = path.join(stateRoot, 'workers', 'openshell-tree', treeKey, 'tree.sqlite3');
  let rowsByLead = new Map();
  let signature = '[]';

  function readJobs() {
    if (!fs.existsSync(treeFile)) return [];
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(treeFile, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 250');
      const nodes = new Map(db.prepare(`SELECT json_extract(json,'$.nodeId') id, json_extract(json,'$.displayName') name,
        json_extract(json,'$.provider') provider, json_extract(json,'$.model') model, json_extract(json,'$.state') state,
        json_extract(json,'$.startedAt') startedAt, json_extract(json,'$.updatedAt') updatedAt,
        json_extract(json,'$.workspaceRoot') folder, json_extract(json,'$.lastTurn.status') turnStatus
        FROM records WHERE key LIKE '["nodes",%' AND kind <> 'array'`).all().filter((row) => row.id).map((row) => [row.id, row]));
      const jobs = [], texts = new Map(), itemSummaries = new Map();
      for (const row of db.prepare(`SELECT key, json AS body
        FROM records WHERE key LIKE '["fleetControl","lanes","fc_%' AND key NOT LIKE '%"rules"%'`).all()) {
        const key = JSON.parse(row.key);
        if (key.length === 5 && key[3] === 'items') {
          let item = null;
          try { item = JSON.parse(row.body); } catch { /* skip malformed lane item row */ }
          if (item && typeof item === 'object') {
            if (key[4] === 0 && typeof item.text === 'string') texts.set(key[2], item.text);
            let sum = itemSummaries.get(key[2]);
            if (!sum) {
              sum = { count: 0, anyHeld: false, allDone: true, anyStatus: false, hasReport: false, heldReason: null };
              itemSummaries.set(key[2], sum);
            }
            sum.count += 1;
            const ist = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
            if (ist) {
              sum.anyStatus = true;
              if (ist === 'held') {
                sum.anyHeld = true;
                if (!sum.heldReason && typeof item.reason === 'string' && item.reason.trim()) sum.heldReason = item.reason.trim();
              }
              if (ist !== 'done') sum.allDone = false;
            } else {
              sum.allDone = false;
            }
            if (typeof item.report === 'string' && item.report.trim()) sum.hasReport = true;
          }
          continue;
        }
        if (key.length !== 3) continue;
        const lane = JSON.parse(row.body);
        if (now() - Date.parse(lane.createdAt || 0) < RECENT_MS) jobs.push({ id: key[2], lane, node: nodes.get(lane.nodeId) || null });
      }
      return jobs.map((job) => {
        const sum = itemSummaries.get(job.id) || null;
        const itemStatus = sum?.anyStatus ? (sum.anyHeld ? 'held' : (sum.allDone && sum.count > 0 ? 'done' : 'active')) : null;
        const hasReport = sum?.anyStatus ? sum.hasReport : null;
        return { ...job, text: texts.get(job.id) || '', itemStatus, hasReport, itemReason: sum?.heldReason || null };
      });
    } finally { db.close(); }
  }

  // Only a job that is known to come from a lead is shown there: the lead's own tool call, or the name of its Fleet connection.
  function ownersOf(jobs, leads) {
    const owner = new Map(), names = new Map(), byId = new Map(leads.map((lead) => [lead.id, lead]));
    for (const lead of leads) {
      for (const [id, row] of collectSubmitted(lead)) { owner.set(id, lead); if (row.name) names.set(id, row.name); }
    }
    for (const { id, lane } of jobs) {
      const lead = owner.has(id) ? null : byId.get(leadOfConnection(lane.createdBy));
      if (lead) owner.set(id, lead);
    }
    return { owner, names };
  }

  function refresh() {
    const leads = getLeads();
    const jobs = readJobs();
    const { owner, names } = ownersOf(jobs, leads);
    const next = new Map();
    for (const { id, lane, node, text, itemStatus, hasReport, itemReason } of jobs) {
      const lead = owner.get(id);
      if (!lead) continue;
      const state = fleetRowState({ lane, nodeState: node?.state, turnStatus: node?.turnStatus, itemStatus, hasReport, itemReason });
      const started = node?.startedAt || lane.createdAt, active = ['running', 'queued'].includes(state.status);
      const ended = active ? null : lane.closedAt || lane.lastFailure?.at || node?.updatedAt || started;
      if (!next.has(lead.id)) next.set(lead.id, []);
      next.get(lead.id).push({
        id: `${FLEET_ROW_PREFIX}${id}`, name: names.get(id) || String(node?.name || 'Fleet worker').replace(/^Subagent /, 'Worker '), role: 'Fleet worker',
        placement: 'fleet', provider: lead.provider || 'custom', model: node?.model || null,
        modelLabel: node?.model && node.model === lead.model ? lead.modelLabel || node.model : node?.model || null,
        computerId: 'local', computerName: 'This computer', folder: node?.folder || null, nodes: 1, checks: [],
        objective: String(text).replace(/\s+/g, ' ').trim().slice(0, 200), contractId: id, runStartedAt: started,
        ...state, elapsedSec: ended ? Math.max(0, Math.round((Date.parse(ended) - Date.parse(started)) / 1000)) : 0, logs: [],
        ...(ended ? { finishedAt: ended } : {}),
      });
    }
    for (const [leadId, rows] of next) {
      const at = (row) => Date.parse(row.finishedAt || row.runStartedAt) || 0;
      const active = rows.filter((row) => !row.finishedAt).sort((a, b) => at(a) - at(b));
      const finished = rows.filter((row) => row.finishedAt).sort((a, b) => at(b) - at(a)).slice(0, SHOWN_FINISHED);
      next.set(leadId, [...active, ...finished]);
    }
    rowsByLead = next;
    const seen = JSON.stringify([...next].map(([leadId, rows]) => [leadId, rows.map((row) => [row.id, row.status, row.name])]));
    if (seen !== signature) { signature = seen; onChange(); return true; }
    return false;
  }

  return Object.freeze({
    refresh,
    rowsFor: (leadId) => rowsByLead.get(leadId) || [],
    contractOf: (leadId, workerId) => (rowsByLead.get(leadId) || []).find((row) => row.id === workerId)?.contractId || null,
  });
}
