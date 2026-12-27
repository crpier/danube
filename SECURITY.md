# Security policy

Danube is a development build. Only run reviewed code in a dedicated test
environment. Do not expose a controller directly to the Internet or run
untrusted pull requests on a trusted worker. A namespace-based worker shares
its host kernel; it is not a virtual machine. See the [worker guide](docs/workers.md)
for runtime choices and their limits.

## Reporting a vulnerability

Use **Security → Report a vulnerability** on the GitHub repository if available.
If the option is missing, open an issue asking only for a private contact
channel. Do not include details of the vulnerability in that issue.

In private, include the affected commit, the component and the observed impact.
Use fictional inputs. Do not send live credentials, signing keys, controller
databases, or private repository contents. No release line currently carries
a security support or response-time guarantee.
