# FastHarness releases

## Standalone local client

Tags matching `client-vX.Y.Z` publish the standalone local client on GitHub
Releases. The version must match the root `package.json`. CI builds and tests
the Bun executable on Linux and macOS for x64 and arm64, and Windows for x64.
The archives contain a standalone executable with the web UI and the MCP catalog
server embedded. The release also includes `SHA256SUMS`. The cloud runtime
deployment uses `v*-deploy.*` tags. npm uses the transport package's `vX.Y.Z` tags.

Download the archive for your platform and compare its checksum against
`SHA256SUMS`. On Windows, use
`Get-FileHash .\fastharness-windows-x64.zip -Algorithm SHA256` in PowerShell.
Extract the archive, then run `./fastharness` on Linux or macOS, or
`.\fastharness.exe` in PowerShell on Windows. It listens at `http://127.0.0.1:4780`.
Install and sign in to Codex CLI or Claude Code to run models. Catalog manifests
and external MCP tools are configured on the host. FastPPT's source-based
workspace MCP additionally requires a separate Bun installation and its
workspace dependencies.

From a source checkout, run `bun run build:client` to create
`dist/fastharness` or `dist/fastharness.exe` on Windows. Run
`bun run test:client` to verify the executable from outside the checkout with
no Bun on its PATH. For the product profiles and MCP configuration, see the
[local setup in README](README.md#三个产品共用本机桥接).

## npm transport

`@fastrd/harness-transport` trusts **FastR-D/FastHarness**, workflow
**publish.yml**, with direct publishing permission. GitHub-hosted Actions uses
OIDC and npm provenance; it does not require a long-lived publishing secret.

1. Update `packages/transport/package.json` to a new version and refresh its
   package-lock using the official npm registry.
2. From `packages/transport`, run `npm ci` and `npm test`.
3. Commit reviewed changes, push main and wait for the Windows/Ubuntu checks.
4. Push the exact matching `vX.Y.Z` tag. The publish workflow validates tag,
   source and package identity, packs once, installs that original archive into
   an external consumer and tests it before publication.
5. Confirm the version, integrity and provenance on public npm and update
   consumers' exact dependency versions and locks.

Partial-run recovery only skips a published version if archive integrity is
identical. A mismatched tag, dirty source, missing verification, changed archive
or conflicting existing version fails; do not overwrite a version or move tags.

Initial 0.1.1 established the npm package and trust configuration through
interactive 2FA. Version 0.1.2 was actually uploaded by the tag-triggered OIDC
workflow, not merely simulated or skipped as an existing version.
