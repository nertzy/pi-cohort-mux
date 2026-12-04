# Rex transport

Rex 1.0.1 can start a local child in a background tab or split using the
existing mux FIFO bootstrap. No login-shell command injection, saved Rex
environment override, or client remote control is needed.

## Probe

With a running local Rex server:

```sh
PI_COHORT_MUX_REX_SPIKE=1 node --test test/rex-transport-spike.test.mjs
```

The test creates its own undisplayed session. For each placement it runs
`rex run --shell=none --focus=false` with the bootstrap as argv and checks:

- The child reports the new block ID, the requested working directory, and
  the digest of a random value received through the FIFO.
- The active window and the parent's focused block stay unchanged in the
  server's layout. This is not a visual check in a connected client.
- Closing the returned block restores the original window layout.

The probe uses `--wait --keep-open` so it can capture the result from a
finished child. These flags are test mechanics, not an adapter lifecycle
policy.

## Exit behavior

A separate run without `--keep-open` showed different outcomes for two
short-lived children. A successful child disappeared. A child that exited
with status 7 remained in its pane; `rex run --wait` returned its status.
Process exit is therefore not sufficient evidence that the block is gone.

Before registering a backend, verify how to observe exits and manual closes
across a disconnect, handle a lost create response without closing an
unrelated block, and distinguish a Rex-owned caller from an inherited
`REX_BLOCK`. The probe does not exercise pi-cohort's execution-backend SPI.
