'use strict';

const fs = require('node:fs');
const { treeLinkRequest } = require('./openshell-tree-link');
function readRoutingConfig(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384
      || process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077))
    throw Object.assign(new Error('Unsafe private contract routing configuration.'), { code: 'FLEET_V5_ROUTING_CONFIG_INVALID' });
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value.version !== 1 || typeof value.socketPath !== 'string' || typeof value.token !== 'string'
      || typeof value.computerId !== 'string' || !value.computerId)
    throw Object.assign(new Error('Invalid private contract routing configuration.'), { code: 'FLEET_V5_ROUTING_CONFIG_INVALID' });
  return value;
}
function createRoutingTransport({ configFile }) {
  const invoke = async (op, request) => {
    const config = readRoutingConfig(configFile);
    const result = await treeLinkRequest({ socketPath: config.socketPath, token: config.token, op, request,
      timeoutMs: op === 'call' ? 620000 : 30000 });
    if (result.error) throw Object.assign(new Error(result.error.message || 'The destination refused the contract call.'), result.error);
    return result.data;
  };
  return { list: () => invoke('list', {}), call: (peer, method, args) => invoke('call', { computerId: peer.computerId, binding: peer.binding, method, args }) };
}
module.exports = { createRoutingTransport, readRoutingConfig };
