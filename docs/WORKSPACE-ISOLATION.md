# TEHarness 3-Tier Workspace Isolation

TEHarness supports three workspace isolation tiers so individuals and teams can pick the right balance of simplicity, cross-workspace privacy, and hardware isolation without disrupting normal workflows.

## Overview

| Tier | Mode ID | At-Rest Encryption | Runtime Isolation | Platform Support |
| --- | --- | --- | --- | --- |
| **Tier 1** | `standard` | Host disk encryption | Per-workspace Knowledge & TEVault scoping | Linux, macOS, Windows |
| **Tier 2** | `encrypted-folder` (shown as *Fenced Folder*) | Host disk encryption only. A per-workspace key with per-member `scrypt` envelopes is created, but the folder's files are **not yet encrypted on disk**: the AES-256-GCM folder sealing in `server/lib/workspace-encryption.mjs` is not wired into runs. Use Tier 3 for encryption at rest. | Linux `bwrap` mount/PID/IPC/UTS namespace portal fence (`server/lib/portal-fence.mjs`) | Linux (full `bwrap` fence), macOS/Windows (Knowledge/Vault isolation only: no fence and no folder encryption) |
| **Tier 3** | `microvm-luks2` | LUKS2 `AES-256-XTS` (512-bit key, Argon2id) unlocked strictly inside the guest Linux kernel | Hardware KVM MicroVM (`qemu-system-x86_64`, `-nic none`, `-monitor none`, `-no-reboot`) + scoped virtio-serial `microvm` MCP portal | Linux x86_64 with `/dev/kvm`, `qemu-system-x86_64`, and `cryptsetup` |

## Trust Boundary & Local Keyfiles

Local state keyfiles (such as TEVault `vault.key` beside `vault.enc` and `.host-wrap.key`) are protected with mode `0600` (owner-only permissions) on POSIX or per-user ACLs on Windows. Their protection relies on the host OS user account and full-disk encryption (FileVault / BitLocker / LUKS) — another process running as the same OS user outside a sandbox can read local state files. Use Tier 3 (`microvm-luks2`) when you need hardware memory separation and guest-only LUKS2 disk unlock.

## Security Invariants

1. **Upward-Only Transitions:** Once a workspace is enrolled in `encrypted-folder` or `microvm-luks2` (or its LUKS2 disk exists), silent downgrades to weaker tiers are refused with HTTP `409 ISOLATION_DOWNGRADE_REFUSED`.
2. **Zero Plaintext VM Snapshots:** `microvm-luks2` workspaces prohibit `vm.mem`/`vm.snap` snapshots (`403 PLAINTEXT_SNAPSHOT_PROHIBITED`), run QEMU with `-monitor none -no-reboot`, and execute clean `sync -> umount /workspace -> cryptsetup close ws_crypt -> poweroff` on stop or hub shutdown.
3. **One-Shot Guest LUKS2 Unlock:** The 32-byte disk key is sent once over a mode-`0600` virtio-serial channel (`ai.toolsenabled.unlock.0`), zeroized immediately in both host and guest RAM, and the unlock socket is unlinked on both sides before the portal daemon starts. Plaintext never mounts on the host filesystem.
4. **Zero East-West VM Network:** MicroVMs run with `-nic none`, exposing only the scoped `/workspace` JSON-RPC portal channel (`ai.toolsenabled.portal.0`) surfaced to leads and workers via the bundled `microvm` MCP connector (`microvm_status`, `microvm_list`, `microvm_read`, `microvm_write`, `microvm_delete`, `microvm_exec`).
5. **Honest Hardware Telemetry:** `GET /api/workspaces/isolation-host` and `teharness microvm status` report actual CPU hardware features (`hardwareAes`, `kvmAccessible`, and `confidentialRamSupported` for AMD SEV-SNP / Intel TDX). On consumer CPUs without SEV-SNP/TDX silicon, TEHarness honestly reports `confidentialRamSupported: false` — hardware isolation is KVM VT-x/AMD-V EPT memory separation plus guest-side LUKS2 disk encryption.

## Enabling MicroVM Mode on Linux

1. Check host readiness:
   ```bash
   teharness microvm status
   ```
2. Build the minimal guest image (`vmlinuz` + `dm-crypt` initramfs + SHA-256 `manifest.json`):
   ```bash
   teharness microvm build-image
   ```
   If `/boot/vmlinuz-$(uname -r)` is root-only on your distribution, pass `--kernel <path> --initrd <path>` (or set `TEHARNESS_KERNEL_SRC` and `TEHARNESS_INITRD_SRC`).
3. Turn on **MicroVM Mode** in **Settings** (GUI or TUI) and set any workspace's **Isolation** mode to **MicroVM + LUKS2** (or start via `POST /api/workspaces/<id>/runtime/start`).
