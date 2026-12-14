# Code & Cross-Platform Test Quality

Judge maintainability, determinism, and Linux/macOS/Windows portability. Uses `request_changes`.

- Keep added functions concise (`<= 100` non-empty lines or clearly structured with step comments) and free of bare empty `catch {}`, `debugger`, or `TODO`/`FIXME` markers.
- Every new/changed test MUST actually execute (`0` silently skipped tests in changed suites) and use deterministic inputs (no flaky sleeps or unseeded `Math.random()`).
- Cross-platform parity is mandatory: guard POSIX file-mode checks (`0o600`/`chmodSync`/`st.mode`) with `process.platform !== 'win32'`, normalize `path.relative(...)` to POSIX `/`, and split lines with `/\r?\n/`.
