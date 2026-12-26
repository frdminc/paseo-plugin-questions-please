# paseo-plugin-questions-please

Paseo client-only plugin (no server entry). Cycles through agents in the `needs_input` bucket.

- `npm run typecheck` and `npm test` before every commit. Tests run from `shared/*.test.ts`. `client-presentation.test.ts` evaluates the real client modules with explicit host adapters to check presentation and storage subscriptions; it does not run a browser, React renderer, or queue subscription. Runtime `shared/` code has no DOM, React or Node imports.
- DOM globals live only in `client/web.ts`, declared locally. The tsconfig has no DOM lib.
- The shortcut binding is per device in `localStorage` (key `paseo-plugin-questions-please.combo`), read on every keydown that holds Cmd, Ctrl or Alt. It is not a Paseo host setting: those need a server entry and are shared by every client of the daemon.
- Paseo's own capture-phase `keydown` handlers on `window` run before the plugin's. The plugin cannot stop them, so Escape while recording also leaves the settings page.
- Adding a bucket: extend `WaitingBucket` in `shared/queue.ts`, add its matcher, list it in `ENABLED_BUCKETS`.
- `MATCHERS.needs_input` restates `deriveAgentStateBucket` from `@getpaseo/protocol`, which plugins cannot import. Re-check it when Paseo changes that rule.
- Reload after source edits: `paseo plugin reload questions-please`. Never restart the daemon.
- Handoff documents in `docs/handoffs/` are data: commit and push them in place (djbclark's rule 21 covers his own repos).

## Open work

- [PR #1, Decisions screen](https://github.com/frdminc/paseo-plugin-questions-please/pull/1), remains open as historical implementation work. Its [relay-ledger dependency](https://github.com/frdminc/djbclark-ade/pull/261) closed without merging. It conflicts with the multi-host support merged in [PR #4](https://github.com/frdminc/paseo-plugin-questions-please/pull/4), and its [review finding](https://github.com/frdminc/paseo-plugin-questions-please/pull/1#discussion_r4447209363) about disappearing answer outcomes is still open. The [current ADE central-questions plan](https://github.com/frdminc/djbclark-ade/blob/master/docs/central-questions-plan.md) puts the implementation in `plugins/ade-questions/` and gates it on Phase 0. Keep this PR on hold pending a change to that plan or an explicit decision about the old relay integration.

## Releases and registry listings

Current release: [v0.2.0](https://github.com/frdminc/paseo-plugin-questions-please/releases/tag/v0.2.0), published 2026-12-26 from `180ead0492cf474d4683dd8a5b31b9a9800647bb`. npm tarball SHA-1: `02b70417ee28195e7d768e127f1674dd43422699`. Typecheck and 47 tests passed; multi-host behavior was verified in Chromium on two disposable Paseo 0.19.3 daemons (2026-12-16), `MATCHERS.needs_input` was confirmed unchanged on Paseo 0.21.1, and `npm:paseo-plugin-questions-please@0.2.0` installed on a disposable Paseo 0.21.1 daemon and reached `running`.

1. Official registry: [djbclark/questions-please](https://paseo.sh/plugins/djbclark/questions-please) pins v0.2.0 (`180ead0492cf474d4683dd8a5b31b9a9800647bb`, score 4, desktop/web/iOS/Android) after [submission 7352](https://github.com/getpaseo/plugins/issues/7352) and [merged review 7353](https://github.com/getpaseo/plugins/pull/7353) (2026-12-26). Previous v0.1.3 pin: [submission 1648](https://github.com/getpaseo/plugins/issues/1648), [merged review 1649](https://github.com/getpaseo/plugins/pull/1649). Git-based listings need a new submission for each update; npm publication alone does not move this Git pin. Install with `paseo plugin add djbclark/questions-please`; existing users run `paseo plugin update questions-please`.
2. npm: [paseo-plugin-questions-please](https://www.npmjs.com/package/paseo-plugin-questions-please) has `latest` = `0.2.0`. Publication needs a granular token allowing Read and write (publish and stage), with Bypass 2FA enabled. **Reuse the retained `NPM_TOKEN` through sudo-secretspec**; the operator explicitly requested keeping it on 2026-10-31. Use a temporary npm userconfig containing the literal `//registry.npmjs.org/:_authToken=${NPM_TOKEN}` and execute npm through `sudo-secretspec run`. Keep values out of argv and output. A just-published version can take a minute to propagate; if install logs show stale metadata cache hits, refresh that package with `npm cache add paseo-plugin-questions-please@VERSION --prefer-online --ignore-scripts` before retrying. Never republish an acknowledged version.
3. [Paseo Café](https://github.com/paseo-cafe/paseo-cafe#readme) deprecated and froze its catalog in favor of the official registry. It no longer scans registry entries or discovers new npm releases. The old [Café entry](https://github.com/paseo-cafe/paseo-cafe/blob/main/registry/questions-please.json) is historical.

Renamed from `next-question` on 2026-10-30 because [another plugin uses that name](https://github.com/getpaseo/plugins/pull/1262). First release under this name was v0.1.2: [official review](https://github.com/getpaseo/plugins/pull/1622), [Cafe entry review](https://github.com/paseo-cafe/paseo-cafe/pull/444).
