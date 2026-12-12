# Required validation

Push the proposed commit to `codex/ci-candidate`. After all three GitHub Actions checks pass, promote that same commit to `main`. Both branches run the workflow. PRs are disabled. The protected branch applies the same three required checks to administrators. If a candidate introduces several commits, each new ancestor must already have three successful checks; the current run validates the tip. Only trusted release maintainers should have write access to these branches or the validation environment.

- `client` verifies the encrypted release assets against their pinned hashes, builds the corresponding web client with TypeScript and runs its unit tests. It decrypts the exact web download with a release-specific grant and compares every regular file against the fresh build. Missing, extra, duplicate and changed files fail the job.
- `server-source` installs the selected revision's hash-locked Python dependencies and runs the release server suite against that revision.
- `deployment-contract` validates the release's Compose model using synthetic settings and checks its published port bindings and service restrictions.

Stage the three encrypted assets in a draft release. Pin its numeric release ID, tag and asset hashes in `release.json`. Generate `web-check.age` for that exact web asset using the `webcheck seal ASSET CI_RECIPIENT` command with the web identity on standard input. Only the sealed file key belongs in Git. The long-lived web and client identities stay with their owners.

Publish the draft against the checked commit after promotion. To repeat validation, dispatch **Required validation** on `main` with **replay_release** enabled. The workflow checks the tagged commit and its release manifest and records each observed result on that commit.
