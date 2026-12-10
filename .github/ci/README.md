# Required validation

Push the proposed commit to `codex/ci-candidate`. After all three GitHub Actions checks pass, promote that same commit to `main`. Both branches run the workflow. PRs are disabled. The protected branch applies the same three required checks to administrators. If a candidate introduces several commits, each new ancestor must already have three successful checks; the current run validates the tip. Only trusted release maintainers should have write access to these branches or the validation environment.

- `client` verifies the encrypted release assets against their pinned hashes, builds the corresponding web client with TypeScript and runs its unit tests.
- `server-source` installs the selected revision's hash-locked Python dependencies and runs the release server suite against that revision.
- `deployment-contract` validates the release's Compose model using synthetic settings and checks its published port bindings and service restrictions.

For a new client or deployment revision, seal fresh CI inputs with the validation recipient and update the asset hashes, release tag and commit in `release.json`. The fixture contains the web build inputs and unit tests from the client archive, the public-server test suite and the deployment configuration with test settings. The long-lived client decryption keys stay with their recipients.

To check a release that predates the workflow, dispatch **Required validation** on `main` with **replay_release** enabled. The workflow verifies the tag, checks out its exact server SHA, tests its pinned client and contract, and records each job's observed conclusion on that release commit. Each record links back to the job that produced it.
