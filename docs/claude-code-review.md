# Claude PR review

`.github/workflows/claude-code-review.yml` asks Claude to review each pull request that changes
code. Claude reads the diff, posts one summary comment on the pull request (updated in place on
every later push, not a new comment each time) and adds inline comments on the lines it has
something to say about. If it finds nothing worth flagging, the summary says so.

It is advisory. Do not add it to the branch protection's required checks: a review that could not
run must never block a merge.

## When it runs

- When a pull request is opened, reopened, marked ready for review, or pushed to, and the change
  touches code: `.ts`, `.tsx`, `.js` or `.jsx` under `apps/` or `libs/`, Prisma schemas under
  `libs/`, or TypeScript under `scripts/` or `tools/`. Pull requests that only change docs, config,
  tests, specs or stories are not reviewed.
- Draft pull requests are skipped until they are marked ready for review.
- A new push cancels the review still running for the previous one.
- To ask for a fresh review of a code pull request, add the `claude-review` label. The workflow
  removes the label again afterwards, so it can be added again later. Create the label once in the
  repository's label settings.

## Turning it on

The review runs on a Claude subscription, through an OAuth token:

1. On a machine where you are signed in to Claude Code, run `claude setup-token` and copy the token
   it prints.
2. In the GitHub repository, open **Settings → Secrets and variables → Actions** and add a
   repository secret named `CLAUDE_CODE_OAUTH_TOKEN` with that token as its value.
3. Install the Claude GitHub App on the repository (run `/install-github-app` in Claude Code, or
   install it from GitHub), so the action can comment as Claude.

Every review counts against the subscription of the person whose token it is, and shares its usage
limits with their own Claude use. Use the account of whoever should carry that cost, and replace
the secret when that person leaves or the token expires.

## Without a token

Without a `CLAUDE_CODE_OAUTH_TOKEN` secret the job passes and does nothing: the first step finds no
token, adds a notice to the run, and every later step is skipped. A clone that has not set up a
token is never blocked or shown a failure. Pull requests from forks and from Dependabot get no
repository secrets, so they are skipped the same way.

## When it fails

- **Usage limit, service outage or network failure.** If the token's subscription has hit its
  usage limit, the service is unavailable or overloaded, or the API could not be reached (a
  connection reset, refused or timed out, a DNS failure), the job passes with a "Claude review skipped" warning and no review is
  posted for that push. The next push (or the `claude-review` label) tries again.
- **Anything else** (an expired or revoked token, a billing problem, an unexpected error) fails the
  job, so it gets noticed. The log names the category only; it never prints model output or raw
  errors. An expired token is fixed by running `claude setup-token` again and replacing the secret.

## Changing the workflow

The action checks its workflow file against the copy on the default branch before it runs. A pull
request that edits `claude-code-review.yml` therefore gets no review: the job ends green in a few
seconds having done nothing. Changes take effect once merged; check them on the next code pull
request.

Keep the `--allowedTools` grants and `track_progress: true`. Without them Claude cannot read the
diff or comment, and the run reports success while posting nothing. The comments in the workflow
explain each setting.
