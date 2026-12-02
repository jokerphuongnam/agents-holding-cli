# Official workflow-engine release checklist

The public CLI is evidence only when installed from its published tag in a clean isolated home/config. Do not use an existing cache, Keychain session, old listener, or local task state as proof.

- [ ] Public server artifact and CLI tag published.
- [ ] Official installer run with fresh isolated `HOME`/config.
- [ ] MCP-only bootstrap verified; optional CLI installed from the public artifact.
- [ ] Company discovery plus default and custom flow configuration verified.
- [ ] Jira authentication and status/project mapping verified.
- [ ] Listener start and autostart verified.
- [ ] Valid/invalid transitions, gate guidance, flags, idempotency/no-spam, resume/recovery, timeout/retry/blocked behavior, parent-child and cross-team behavior verified.
- [ ] Full client tests and syntax checks pass.
- [ ] MCP production deployment recorded.
- [ ] Current machine updated from the public tag, listener restarted/autostarted, and a real Jira task verified.

The release report must separate fresh-install/cross-machine evidence from local-only evidence.

## Client publication is separate from server deployment

Merging `agents-holding-server` and deploying its `supabase-vYYYYMMDDNN` tag does not publish a client update. `holding update` downloads the newest published numeric release from `jokerphuongnam/agents-holding-cli` and installs that release's `full/client/scripts` payload. Therefore a server `scripts/VERSION` bump alone cannot update customer machines.

For every client-facing change:

1. Sync the intended client code into `agents-holding-cli/full/client/scripts` and set `VERSION` to the build being released.
2. Push the CLI commit to `main`, create/push the matching `vYYYYMMDDNN` tag, and wait for the Release client workflow to publish its `.tar.gz` asset.
3. Verify the Git tag, GitHub release asset, and the asset's embedded `full/client/scripts/VERSION` all match. Do not treat a Supabase tag as a CLI release.
4. Run `holding update` on a customer machine and confirm the reported `now` version advanced.

If `holding update` reports the same version, check the newest non-future tag and published release asset in `agents-holding-cli` first; the command only installs what that public repo has released.
