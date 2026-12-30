# pi-cohort-mux-rex

A Rex execution backend for `pi-cohort`. It needs a local Rex
server, the `rex` CLI on PATH and Pi running inside a Rex terminal block.
The adapter has been tested with Rex 1.0.1.

Install the host and adapter, then start a fresh Pi session inside Rex:

```sh
pi install npm:pi-cohort
pi install npm:pi-cohort-mux-rex
```

Each child opens in a background Rex window. Set
`PI_COHORT_MUX_REX_PLACEMENT=split` to split right of the caller instead.
Neither placement selects the new child. Rex starts the command directly;
the child receives its environment through the shared owner-only FIFO.

The adapter reports process exit separately from block removal. A child that
exits with status 0 closes its block; a non-zero exit or signal leaves the
block and its terminal output available. Releasing a lease stops emitting
events without blocking the caller, and keeps a bounded background wait for a
still-running child so an exit 0 still closes its block while a crash or a
child that keeps running stays open. Cohort can reattach or explicitly close
the block later using the persisted handle.

## Standalone Runner

Outside `pi-cohort`, run any command visibly in a Rex tab or split through the
same secret-free owner-only FIFO transport and exit/teardown lifecycle:

```sh
pi-cohort-mux-rex-run --label "worker" --cwd /path/to/repo --placement tab -- /path/to/cmd arg1
```

Options: `--label <text>`, `--cwd <dir>`, `--placement <tab|split>`,
`--keep-open` (preserve the block even on exit 0), `--timeout <seconds>`
(close the block and exit 124), `--pass-env <KEY>`, `--unset-env <KEY>`, and
`--json`. Programmatic callers can import `runInRex`, `runCli`, and
`parseRunnerArgs` from `pi-cohort-mux-rex/runner`.

For a live check, run this from the workspace with a local Rex server:

```sh
PI_COHORT_MUX_REX_SPIKE=1 node --test test/rex*.test.mjs
```

The live tests create their own sessions and remove them by full session ID.
