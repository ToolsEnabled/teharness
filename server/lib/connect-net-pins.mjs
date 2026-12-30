/**
 * SHA-256 pins for the built-in private-network client (`teharness connect network`).
 * Generated from the published build; TEHarness runs a downloaded client only if it matches exactly.
 * Upstream: open-source Tailscale v1.104.7 (commit cbc74fe48ef1b1649f69a4d9a602319427e25102), BSD-3-Clause.
 */
const deepFreeze = o => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o); };
export const NET_CLIENT = deepFreeze({
  "version": "1.104.7",
  "upstreamCommit": "cbc74fe48ef1b1649f69a4d9a602319427e25102",
  "license": {
    "file": "LICENSE",
    "size": 1515,
    "sha256": "a7ca6186a7963a0a60740f6047760eecd7a0234e8c38bd7e1e0bbcb324bda45b"
  },
  "platforms": {
    "linux-x64": {
      "file": "teharness-net",
      "size": 45396092,
      "sha256": "1528d3deda1890e64d8fad1451fe88d75c785fcb53553e19624f7dfabd3fc139"
    },
    "linux-arm64": {
      "file": "teharness-net",
      "size": 41943164,
      "sha256": "13eb9bcae12f680129c9b8ab5495985c8baf63facb164a008f94df20e61beae2"
    },
    "darwin-arm64": {
      "file": "teharness-net",
      "size": 28191618,
      "sha256": "e29b099ff0be17b09674da74b43e9965d1d9893d2d983f093cebf029178d9fb3"
    },
    "darwin-x64": {
      "file": "teharness-net",
      "size": 30332432,
      "sha256": "78fb2a14cdd9eafcf942d5dff97223cf98c6db4c693a639a2c714c5ee1a86f11"
    },
    "win32-x64": {
      "file": "teharness-net.exe",
      "size": 30141440,
      "sha256": "3648909b06226c4bdef36bdc2812a7f51bc28c4cef3cf8a3518b43251631eb76"
    },
    "win32-arm64": {
      "file": "teharness-net.exe",
      "size": 27476480,
      "sha256": "300db4b6d6f0a8a2f856ed1a8710f4e0e4208e49a334d4a54fddb9c43d0232c7"
    }
  }
});
