// Slots that a model server reserves for doctors. The server keeps the number and decides who gets a slot; the hub
// only reads it, changes it and says when a doctor is done (`/internal/doctor-slots`, answered on this computer only).
import { serverAddress } from './model-server.mjs';
import { isLoopbackBaseUrl } from './prompt-auth.mjs';

const whole = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

async function call(baseUrl, body, { fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const at = isLoopbackBaseUrl(baseUrl) ? serverAddress(baseUrl) : null;
  if (!at) return { status: 404, body: null };
  try {
    const res = await fetchImpl(`${at}/internal/doctor-slots`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json', connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

/** `state` is "ok", "none" (this server can't reserve slots) or "away" (it does not answer). */
function described({ status, body }) {
  const s = body?.slots && typeof body.slots === 'object' ? body.slots : {};
  const total = whole(s.total);
  if (status !== 200 || !total) return { state: status ? 'none' : 'away' };
  return {
    state: 'ok',
    total,
    reserved: Math.min(total, whole(s.reserved) ?? 0),
    inUse: whole(s.in_use) ?? 0,
    doctors: whole(s.doctors) ?? 0,
    doctorsWaiting: whole(s.doctors_waiting) ?? 0,
    agentsCached: whole(s.agents_cached) ?? 0,
    agentsWaiting: whole(s.agents_waiting) ?? 0,
    note: typeof s.note === 'string' ? s.note.replace(/\s+/g, ' ').trim().slice(0, 200) : '',
  };
}

export async function readDoctorSlots(baseUrl, options) {
  return described(await call(baseUrl, null, options));
}

/** Changes the number on the server while it runs. The answer says how it is now. */
export async function reserveDoctorSlots(baseUrl, reserved, options) {
  const answer = await call(baseUrl, { reserved }, options);
  const message = typeof answer.body?.error === 'string' ? answer.body.error : answer.body?.error?.message;
  return { ok: answer.status === 200 && answer.body?.ok === true, slots: described(answer), message: message || null };
}

/** The doctor's run is over: its slot goes back at once instead of being kept for its next step. */
export async function endDoctorRun(baseUrl, run, options) {
  return (await call(baseUrl, { run_over: run }, options)).status === 200;
}

/** One sentence that says what the reserved number does. */
export function reservedSentence(slots) {
  if (slots?.state === 'away') return 'This instance does not answer, so its reserved slots can\'t be read or changed now.';
  if (slots?.state !== 'ok') return 'This instance can\'t reserve slots: a doctor starts when a slot is free.';
  const { total, reserved } = slots;
  if (!reserved) return 'No slot is reserved: a doctor starts when a slot is free.';
  return reserved === 1
    ? `When a doctor is needed it starts at once, even if all ${total} slots are busy; otherwise agents use all ${total}.`
    : `Up to ${reserved} doctors start at once when needed, even if all ${total} slots are busy; agents use every slot no doctor needs.`;
}

/** `8/8 slots · 2 doctors · 2 agents cached` */
export function doctorSlotsText(slots) {
  if (slots?.state !== 'ok') return '';
  const some = (n, one, many = `${one}s`) => (n ? `${n} ${n === 1 ? one : many}` : '');
  return [
    `${slots.inUse}/${slots.total} slots`,
    some(slots.doctors, 'doctor'),
    some(slots.doctorsWaiting, 'doctor waiting', 'doctors waiting'),
    some(slots.agentsCached, 'agent cached', 'agents cached'),
    some(slots.agentsWaiting, 'agent waiting', 'agents waiting'),
  ].filter(Boolean).join(' · ');
}
