# Contract: GitHub, push, pull and branches (0.7.0)

Rust: `github.rs` (account, API, new repository), `git_sync.rs` (push, pull, branches; tests in
`git_sync_tests.rs`), `git.rs` (status, diff, commit, and running git). UI: `GitHubCard.tsx`
(Settings, Workspace), `GitSync.tsx` (inside the Changes drawer), `lib/github.ts`, `github.css`.

## Rules

- **Only the user pushes.** These commands are called by buttons. None is an AI tool.
- **The token** is in Credential Manager (`Altair (GitHub token)`) and in Rust. No command returns it.
  Git gets it through `ALTAIR_GITHUB_TOKEN` in the environment of one command, read by a credential
  helper set with `-c`, and only when every address of the remote is `https://github.com`
  (`Auth::for_urls`). Everything git says goes through `scrub`.
- **Hooks don't get the token.** A command with the token runs with `core.hooksPath=/dev/null`;
  `pre_push` runs the repository's pre-push hook first, without it. Without a token git runs hooks itself.
- **Other remotes** (SSH, other hosts, or GitHub without a token) use the user's own git setup.
- **Nothing is forced.** Push fetches first, stops when the remote has newer commits, and sends one
  full `from:to` refspec without `+`.
- **No work gets lost.** `in_the_way` refuses a switch or pull that would write over untracked or
  *ignored* files (git overwrites ignored ones silently). Switching needs a clean set of tracked files.
  A pull with commits on both sides is tried with `git merge-tree` first; a merge that still fails is aborted.
- Submodules are never updated or changed; the UI says when one should be.

## Commands

| Command | Args | Returns |
| --- | --- | --- |
| `github_status` | | git installed, token set, account and abilities, the PC's own sign-in |
| `github_connect` / `github_disconnect` | `{ token }` / | the account / null (the PC's own sign-in stays) |
| `github_create_repo` | `{ root, name, private }` | `{ name, url, pushed, problem? }` |
| `git_init`, `git_sync_state`, `git_fetch` | `{ root }` | `SyncState` |
| `git_push` / `git_pull` | `{ root }` | `{ commits, branch, output }` / `Moved` |
| `git_branches` | `{ root }` | `Branch[]` |
| `git_switch` / `git_create_branch` | `{ root, name, remote? }` / `{ root, name }` | `Moved` |

Errors have a `code` the UI acts on: `dirty` and `in-the-way` (files in `detail`), `behind`, `conflicts`,
`protected`, `auth`, `permission`, `workflow`, `offline`, `detached`, and others in `explain`.

## Later

GitHub's device sign-in needs an OAuth app registered by the owner of Altair. Its access token goes to
`keep` in `github.rs`, which checks and stores it; the rest stays the same.

## Testing with a mock

Debug builds take `ALTAIR_GITHUB_API` and `ALTAIR_GITHUB_WEB`, only as `http://127.0.0.1:<port>`; the
token then has its own Credential Manager entry. Unit tests run git without this PC's git settings.
