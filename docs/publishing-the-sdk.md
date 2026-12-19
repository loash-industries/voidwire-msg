# Publishing the SDK to npm

How to publish `@voidwire/msg-sdk` (`sdk/ts`) as a public npm package with the
same security design as our other public packages (see
`loash-industries/keyspace`'s `publish.yml`):

- **No npm token anywhere.** CI publishes through npm trusted publishing
  (OIDC). GitHub mints a short-lived token for one workflow file in one
  environment, and npm swaps it for a publish credential.
- **Staged releases.** CI can only *stage* a version. Nobody can install it
  until a maintainer approves it with 2FA. A compromised workflow, dependency
  or GitHub account can stage a version but can't ship one.
- **Build and publish run in separate jobs.** Dependency install and build
  scripts run in a job with a read-only token and no OIDC token. The release
  job reinstalls with lifecycle scripts turned off and publishes the build
  output it downloads from the first job.
- **Provenance.** The repo is public, so npm attaches a provenance attestation
  that links each version to the commit and workflow run that built it.
- **Pinned actions.** Every `uses:` is pinned to a commit SHA, and
  `workflow-lint.yml` enforces it.

All of this comes from
`loash-industries/public-workflows/.github/workflows/js-semantic-release.yml`
at **v0.3.1** (`07910f832a96bfc3557dba155356bd902eee47b6`), the version
`sdk.yml` already pins. The workflow's README is the reference for its inputs.

## Where things stand

| | State |
|---|---|
| Package name `@voidwire/msg-sdk` on npm | Not taken (404) |
| npm org `voidwire` | Unknown. Check on npmjs.com (step 2) |
| GitHub repo | Public, so provenance works |
| GitHub environments | None yet |
| `sdk/ts/package.json` | `"private": true`, exports point at `src/*.ts`, no `repository`, no `files` |
| `LICENSE` | None in the repo. Add one before the first publish |
| Release job | None. `sdk.yml` only validates |
| Build | `npm run build` (in `sdk/ts`) emits working `dist/*.js` and `*.d.ts` |

## Blocker: workspace lockfile in public-workflows

`js-semantic-release.yml` runs everything in `working_directory`, which has to
be `sdk/ts`. Both semantic-release and the "Stage release on npm" step read the
package's own `package.json` from there. But its install action
(`node-base-actions` v0.3.0) looks for the lockfile at
`<working_directory>/package-lock.json`. Our lockfile is at the repo root
(`sdk/ts` is an npm workspace), so `actions/setup-node` fails with *"Some
specified paths were not resolved, unable to cache dependencies"* before
anything installs.

Running from the repo root with `@semantic-release/npm`'s `pkgRoot: "sdk/ts"`
doesn't work either. The staging step compares the version in the
**root** `package.json`, sees no change, and stages nothing.

**Fix (public-workflows PR, then a new tag):** add an `install_directory`
input, defaulting to `working_directory`, to `node-base-actions` and
`js-semantic-release.yml`. Use it for the lockfile path and for `npm ci`.
Keep running build, semantic-release and staging in `working_directory`. We'd
then pass `install_directory: "."` and `working_directory: sdk/ts`. Bump the
pin in `sdk.yml` to the new tag (validate and release must use the same SHA).

Everything below assumes that fix. The other steps can be done in parallel.

## 1. Get the package ready to publish (repo PR)

### `sdk/ts/package.json`

```jsonc
{
  "name": "@voidwire/msg-sdk",
  "version": "0.0.0-semantic-release",   // semantic-release writes the real one from the tag
  // remove "private": true
  "license": "<chosen license>",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/loash-industries/voidwire-msg.git",  // npm checks this against the provenance
    "directory": "sdk/ts"
  },
  "publishConfig": {
    "access": "public"
    // leave "registry" unset. If you set it, it must be exactly
    // "https://registry.npmjs.org/" WITH the trailing slash, or
    // @semantic-release/npm won't try OIDC.
  },
  "engines": { "node": ">=22.18" },
  "files": ["dist", "README.md", "LICENSE"],
  "exports": {
    ".": {
      "source": "./src/index.ts",      // workspace dev only, see below
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    // ...existing scripts
  },
  "devDependencies": {
    "semantic-release": "^25.0.0",                     // brings @semantic-release/npm >= 13.1 / npm >= 11.5.1, needed for OIDC
    "conventional-changelog-conventionalcommits": "^9.0.0",
    // ...existing devDependencies
  }
}
```

Today the dapp and the tests import TypeScript source straight from `src/`.
Once `exports` points at `dist/`, they'd need a build first. The `source`
condition keeps the workspace on `src/`:

- `examples/dapp/vite.config.ts`: `resolve: { conditions: ['source', ...] }`
- `examples/dapp/tsconfig.json`: `"customConditions": ["source"]`

Published consumers don't set `source`, so they get `dist/`.

Also:

- Add `LICENSE` at the repo root and copy it into `sdk/ts`, or reference it in
  `files`.
- Consider moving `@mysten/sui` to `peerDependencies`. The README already tells
  apps to install it alongside, and two copies cause `instanceof` and BCS type
  mismatches.
- Update the "Install" section of `sdk/ts/README.md` (it says the SDK isn't
  published).
- Check the tarball: `npm pack --dry-run -w @voidwire/msg-sdk` should list only
  `dist/`, `README.md`, `LICENSE` and `package.json`.

### `sdk/ts/.releaserc.json`

Same as keyspace's, plus a package-specific tag format so SDK tags don't
collide with anything else in this repo:

```json
{
  "branches": ["main"],
  "tagFormat": "msg-sdk-v${version}",
  "plugins": [
    ["@semantic-release/commit-analyzer", {
      "preset": "conventionalcommits",
      "releaseRules": [
        { "breaking": true, "release": "major" },
        { "revert": true, "release": "patch" },
        { "type": "feat", "release": "minor" },
        { "type": "fix", "release": "patch" },
        { "type": "perf", "release": "patch" }
      ]
    }],
    ["@semantic-release/release-notes-generator", { "preset": "conventionalcommits" }],
    ["@semantic-release/npm", { "npmPublish": false }],
    "@semantic-release/github"
  ]
}
```

- `npmPublish: false` is required with staged publishing. semantic-release runs
  without npm credentials, and the workflow's next step runs
  `npm stage publish`. If you leave it out, the release fails with
  `ENONPMTOKEN` before tagging.
- Don't add `@semantic-release/git` or `@semantic-release/changelog`. Since
  DEVOPS-22 the release job pushes only the tag and the GitHub Release, never
  a commit to `main`.

**Decide before the first release:**

- **Which commits count.** semantic-release looks at *every* commit since the
  last `msg-sdk-v*` tag, not only those under `sdk/`. So a `feat(server): ...`
  bumps the SDK. Either add
  [`semantic-release-monorepo`](https://github.com/pmowrer/semantic-release-monorepo)
  (`"extends": "semantic-release-monorepo"`) to filter by path, after checking
  that it supports semantic-release 25 and reviewing it as a new dependency of
  the release job, or accept repo-wide bumps. The push `paths:` filter in
  `sdk.yml` only decides when the workflow runs, not which commits are analyzed.
- **First version.** With no prior tag, semantic-release's first release is
  `1.0.0`. To stay on 0.x, push a tag `msg-sdk-v0.1.0` on the commit that should
  count as 0.1.0 before the first run. After that, `feat` gives 0.2.0, but a
  breaking change still goes to 1.0.0.

## 2. npmjs.com setup

Do this from a maintainer account. 2FA must be on: **Account → Two-Factor
Authentication**, preferably with a security key.

1. **Org/scope.** Go to `https://www.npmjs.com/org/create` and create the
   `voidwire` org on the free plan (public packages). If the name is taken,
   choose another scope and rename the package everywhere first. Under **Members**,
   invite only people who will approve releases, and confirm each one has 2FA
   on. Under **Teams**, give the team that holds publishers *read-write* on the
   package once it exists, and everyone else read-only.

2. **Claim the name with a placeholder.** You can only add a trusted publisher
   to a package that already exists, so publish one throwaway version by hand.
   Don't publish real code this way: real versions should all come from CI with
   provenance.

   ```sh
   mkdir /tmp/msg-sdk-placeholder && cd /tmp/msg-sdk-placeholder
   cat > package.json <<'EOF'
   {
     "name": "@voidwire/msg-sdk",
     "version": "0.0.0",
     "description": "Placeholder. Real releases are published from CI.",
     "repository": { "type": "git", "url": "git+https://github.com/loash-industries/voidwire-msg.git", "directory": "sdk/ts" },
     "license": "<chosen license>"
   }
   EOF
   echo "# @voidwire/msg-sdk (placeholder)" > README.md
   npm login                       # browser login with 2FA
   npm publish --access public     # prompts for 2FA
   npm logout
   ```

   If `npm login` created a token, revoke it under **Account → Access Tokens**.

3. **Add the trusted publisher.** Open
   `https://www.npmjs.com/package/@voidwire/msg-sdk` → **Settings** →
   **Trusted Publisher** → **GitHub Actions**:

   | Field | Value |
   |---|---|
   | Organization or user | `loash-industries` |
   | Repository | `voidwire-msg` |
   | Workflow filename | `sdk.yml`: the **calling** workflow in this repo, not `js-semantic-release.yml` |
   | Environment name | `prd` |
   | Permission | **npm stage publish** |

   Make sure the permission is **npm stage publish**, not *npm publish*. The
   OIDC exchange succeeds either way, so a wrong permission only fails at
   `npm stage publish` with `403 OIDC permission denied for this action`, after
   the tag is already pushed (see [Recovery](#recovery)).

4. **Lock down publishing access.** On the same Settings page, under
   **Publishing access**, choose **Require two-factor authentication and
   disallow tokens**. Trusted publishing still works. Classic and granular
   tokens stop working for this package, so a leaked token can't publish.

5. **Check for leftover tokens.** Under **Account → Access Tokens** (yours, and
   ask the other org members), revoke anything with write access to
   `@voidwire`. Don't add `NPM_TOKEN` to the repo or the environment: the
   workflow ignores it under trusted publishing anyway.

## 3. GitHub setup

1. **Environment `prd`.** Go to **Settings → Environments → New environment**
   and name it `prd`, exactly as on npm. Under **Deployment branches and
   tags**, choose **Selected branches and tags** and add `main`.

   This setting is what actually keeps publishing safe. `sdk.yml` also runs on
   pull requests, and a PR can edit the workflow. But npm only trusts jobs in
   `prd`, and GitHub won't start a `prd` job from a PR ref. Fork PRs get no OIDC
   token at all.

   *Required reviewers* are optional. Staged publishing already requires a
   human approval before anything is installable. A reviewer would add a
   second check before the tag is pushed.

   Leave the environment with no secrets.

2. **Tag rules.** The release job pushes `msg-sdk-vX.Y.Z` with the job's
   `GITHUB_TOKEN`. If an org or repo ruleset restricts tag creation, allow
   `msg-sdk-v*` for GitHub Actions or the release fails.

3. **Conventional commits.** Releases come from commit messages on `main`
   (`feat:`, `fix:`, `feat!:` / `BREAKING CHANGE:`). With squash merges, the PR
   title becomes the commit message. Check titles in review, or add a
   PR-title lint.

## 4. Release job (repo PR)

Add to `.github/workflows/sdk.yml` and replace the "There is no release job
yet" comment. The top-level `permissions` stay as they are. The release job
grants its own:

```yaml
  release:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    needs: [validate-code]
    uses: loash-industries/public-workflows/.github/workflows/js-semantic-release.yml@<new SHA> # <new tag>
    permissions: # tag + GitHub Release + npm OIDC, with the job's own token (DEVOPS-22)
      contents: write
      issues: write
      pull-requests: write
      id-token: write
    with:
      node_version: "22"
      environment: prd               # must match the npm trusted publisher
      npm_client: npm
      install_directory: "."         # from the public-workflows fix above
      working_directory: sdk/ts
      build_output_path: dist
      # No NPM_TOKEN: the trusted publisher on npmjs.com names sdk.yml and prd.
      npm_trusted_publishing: true
      # CI only stages. A maintainer runs `npm stage approve <id>` (2FA).
      npm_staged_publishing: true
```

Also pin `validate-code` to the same new SHA.

Before releasing, the workflow checks that `publishConfig.registry` is unset or
exactly `https://registry.npmjs.org/`, and that semantic-release would publish
with npm 11.5.1 or later. If either is wrong, it fails before tagging.

## 5. Shipping a release

1. Merge a `feat:`/`fix:` commit to `main`.
2. `sdk.yml` validates, then `release` builds (in a job without the OIDC
   token), tags `msg-sdk-vX.Y.Z`, creates the GitHub Release and runs
   `npm stage publish`.
3. The run's **Summary** page shows the stage ID and the exact command. To
   inspect the tarball first, run `npm stage download <id>`.
4. A maintainer approves it, with npm 11.21 or later and 2FA:

   ```sh
   npm stage list @voidwire/msg-sdk
   npm stage approve <id>
   ```

   You can also approve it on the package page on npmjs.com. To discard it,
   run `npm stage reject <id>`.
5. Verify: the version page on npmjs.com shows a **Provenance** section that
   links to the commit and run. Consumers can check it with
   `npm audit signatures`.
6. After the first real release, deprecate the placeholder:
   `npm deprecate @voidwire/msg-sdk@0.0.0 "Placeholder. Use a later version."`

## Recovery

**Tag pushed, but staging failed** (wrong trusted-publisher permission,
environment mismatch, npm outage). No release commit is pushed, so after
fixing the cause:

1. Delete the tag (`git push origin :refs/tags/msg-sdk-vX.Y.Z`) and its GitHub
   Release.
2. Re-run the failed workflow run. It re-releases the same commit as X.Y.Z.

**A staged version was rejected.** The tag and GitHub Release stay. The next
qualifying commit releases X.Y.(Z+1). If you want to reuse X.Y.Z instead,
delete the tag and release and re-run, as above.

**Suspected compromise.** Remove the trusted publisher on npmjs.com (Settings →
Trusted Publisher). That stops CI from staging anything. Reject anything
pending (`npm stage list`). Approved versions can be deprecated, or unpublished
within npm's unpublish window.

## Checklist

- [ ] public-workflows: `install_directory` support, new tag
- [ ] `LICENSE` added
- [ ] `sdk/ts/package.json`: not private, `repository`, `files`, `exports` → `dist`, `publishConfig.access`, semantic-release 25
- [ ] `source` condition wired into the dapp's Vite and TS config
- [ ] `sdk/ts/.releaserc.json` with `tagFormat` and `npmPublish: false`
- [ ] Decided: commit filtering (monorepo plugin or not), first version
- [ ] npm: `voidwire` org, members with 2FA
- [ ] npm: placeholder `0.0.0` published, login token revoked
- [ ] npm: trusted publisher `loash-industries/voidwire-msg`, `sdk.yml`, `prd`, **npm stage publish**
- [ ] npm: publishing access = require 2FA and disallow tokens
- [ ] GitHub: `prd` environment limited to `main`, no secrets
- [ ] GitHub: tag rulesets allow `msg-sdk-v*`
- [ ] `sdk.yml`: `release` job, both jobs pinned to the new SHA
- [ ] First release staged, approved, provenance visible; placeholder deprecated
