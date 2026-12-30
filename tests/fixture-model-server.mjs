/** Stand-in model servers for tests: each one answers what `fixtures/model-servers.json` writes down for its kind. */
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';

export const MODEL_SERVERS = JSON.parse(fs.readFileSync(new URL('./fixtures/model-servers.json', import.meta.url), 'utf8')).servers;
export const answersOf = (id) => structuredClone(MODEL_SERVERS.find((server) => server.id === id).answers);

/**
 * Starts one. `server.answers` can be changed while it runs, `server.slowMs[path]` delays one path, `server.asked` holds
 * the paths that were asked, and `server.requests` the chat requests. A chat request is answered with `server.reply`.
 * `server.stop()` takes it off its port, and `server.start()` brings it back there.
 */
export async function modelServer(id, { reply = 'Done.', key = '' } = {}) {
  const server = { answers: answersOf(id), asked: [], requests: [], slowMs: {}, reply };
  const listener = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === null ? '' : JSON.stringify(body));
    };
    if (key && req.headers.authorization !== `Bearer ${key}`) return send(401, { error: { message: 'Invalid API Key' } });
    if (req.method === 'POST' && path.endsWith('/chat/completions')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      server.requests.push(JSON.parse(body || '{}'));
      if (typeof server.reply === 'function') return server.reply(res, server.requests.at(-1));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: server.reply } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    if (req.method !== 'GET') return send(404, null);
    server.asked.push(path);
    if (server.slowMs[path]) await new Promise((resolve) => { setTimeout(resolve, server.slowMs[path]); });
    const answer = server.answers[path];
    return answer ? send(answer.status, answer.body) : send(404, null);
  });
  server.start = async () => {
    listener.listen(server.port || 0, '127.0.0.1');
    await once(listener, 'listening');
    server.port = listener.address().port;
  };
  await server.start();
  server.address = `http://127.0.0.1:${server.port}`;
  server.url = `${server.address}/v1`;
  server.stop = () => new Promise((resolve) => { listener.close(resolve); listener.closeAllConnections(); });
  server.close = server.stop;
  return server;
}
