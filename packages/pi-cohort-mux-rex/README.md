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

The adapter reports process exit separately from block removal. While an
observer is attached, a successful process exit closes its block; a failure
leaves the block and its terminal output available. Releasing a lease stops
observation without closing anything. Cohort can reattach or explicitly
close the block later using the persisted handle.

For a live check, run this from the workspace with a local Rex server:

```sh
PI_COHORT_MUX_REX_SPIKE=1 node --test test/rex*.test.mjs
```

The live tests create their own sessions and remove them by full session ID.
