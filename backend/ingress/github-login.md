# Optional GitHub login (single mapped operator)

The site remains signed-key only without `github-login.json`. This ingress uses
GitHub App **user authorization**, not installation tokens. Review the app’s
permissions before enabling it. Set its callback to exactly
`https://HOST/auth/github/callback`. Do not enable extra scopes or webhooks.

1. Install Python Authlib, requests and gunicorn on the controller host. Install
   `github_login.py` root-owned under `/usr/local/lib/danube/` and the system
   unit `danube-github-login.service`. Set `DANUBE_CHECK_ORIGIN`,
   `GITHUB_CLIENT_ID` and `GITHUB_USER_ID` in `/etc/danube/github-login.env`.
   Store the client secret alone in root-only `/etc/danube/github-client`.
   Keep one worker: browser-bound state and PKCE last five minutes in memory.
2. Use the existing `danube` controller user and `http` edge group. In private
   controller state link `github-grants` to `/run/danube-grants`. Enable the
   unit. Include `github-login.nginx.conf` inside the exact TLS virtual host
   with the `danube_login` rate zone. Disable request logging including query
   strings at every hop. Keep the existing API allowlist and CSP intact.
3. Independently verify the GitHub numeric user ID and the existing member.
   Place a private mode-0600 `github-login.json` in controller state with
   `{"user":123,"roster":"REVIEWED_REVISION","login":WELCOME_OBJECT}`.
   Use an installation-bound `login welcome --inspect-latest` selection for
   ordinary branches only. The ID must match both configurations. Review
   each roster revision before updating the pin. This does **not** renew
   membership. A stale roster stops access, including new sign-ins.
4. Exercise login, reload, evidence and sign-out. Verify denial for unlinked
   accounts with `python backend/checks/github-login.py` (mock GitHub).

The provider drops the user token after `/user`; it never persists it. The
controller consumes a single-use assertion within one minute and keeps up to
16 sessions in memory for at most 12 hours, bounded by roster freshness.
The browser cookie survives a browser restart; a controller restart requires
re-authentication. These sessions are read-only and separate from signed SSH
history and signed-session listings. Use Account & sessions to sign out all
GitHub sessions. For emergency revocation stop the ingress, remove the binding
and restart the controller before re-enabling. Revoking on GitHub alone does
not terminate an existing local session. Never back up runtime grants.
