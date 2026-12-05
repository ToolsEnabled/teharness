import { setTimeout as delay } from 'node:timers/promises';

// The hub preserves pending turns across a demo reset request. Finish the preceding
// preview scenario before reseeding the private test workspace.
export async function resetPreview(url, settings = {}) {
  const deadline = Date.now() + 15000;
  while (true) {
    const snapshot = await fetch(url + '/api/state');
    if (!snapshot.ok) throw new Error('Reading Preview state returned ' + snapshot.status);
    const { leads } = await snapshot.json();
    const busy = leads.some(lead => lead.status === 'working' || lead.queue?.count
      || lead.messages.some(message => message.streaming));
    if (busy) {
      if (Date.now() >= deadline) throw new Error('Preview work did not settle before reset');
      await delay(100);
      continue;
    }
    const response = await fetch(url + '/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...settings, resetDemo: true }),
    });
    const body = await response.json();
    if (response.ok) return;
    if (response.status !== 409 || body.error !== 'lead_work_pending' || Date.now() >= deadline) {
      throw new Error('Preview reset returned ' + response.status + ': ' + (body.message || body.error));
    }
    await delay(100);
  }
}
