import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { STATUS_CODES } from "node:http"

// Exercise the controller directly so that rejection by the client or
// the SSH restriction cannot mask a missing authorization check.
export async function retryOrderChecks({ json, installation, key, scope, inspect, claimed }) {
  const purpose = "danube-validation-retry-v2"
  const issue = () => json("access", "invite", ...scope)
  const sign = (message, namespace = purpose) =>
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-Y", "sign", "-n", namespace, "-f", key], {
      input:
        JSON.stringify(
          message.invitation && namespace !== "danube-validation-retry-v1"
            ? {
                installation: message.installation,
                port: message.invitation.port,
                permission: message.invitation.permission,
              }
            : message,
        ) + "\n",
      encoding: "utf8",
    })
  const submit = async (order, expected, signature = sign(order), headers = {}) => {
    const port = order.invitation.port
    const response = await fetch(`http://127.0.0.1:${port}/dev/job/retry-signed`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close", ...headers },
      body: JSON.stringify({ order, signature }),
      signal: AbortSignal.timeout(10000),
    })
    assert.equal(response.status, expected)
    if (!headers.origin) assert.equal(response.headers.get("cache-control"), "no-store")
    assert.equal(response.headers.get("danube-retry"), null)
    assert.equal(await response.text(), `${STATUS_CODES[expected]}\n`)
  }
  const wrong = { installation: { id: "c".repeat(64) }, invitation: issue() }
  await submit(wrong, 401)
  await submit({ installation, invitation: wrong.invitation }, 401)
  const other = { installation, invitation: issue() }
  await submit(other, 401, sign(other, other.invitation.purpose))
  const legacy = { installation, invitation: issue() }
  await submit(legacy, 401, sign(legacy, "danube-validation-retry-v1"))
  const claim = { installation, invitation: issue() }
  await submit(claim, 401, sign(claim.invitation, claim.invitation.purpose))
  const tampered = { installation, invitation: issue() }
  tampered.invitation.permission.scope.job = "other"
  await submit(tampered, 401)
  const read = { installation, invitation: json("access", "invite", ...inspect) }
  await submit(read, 400)
  json("access", "revoke", read.invitation.permission.id)
  await submit({ installation, invitation: claimed }, 401)
  const fresh = { installation, invitation: issue() }
  await submit(fresh, 400, sign(fresh), { authorization: `Bearer ${"f".repeat(64)}` })
  await submit(fresh, 403, sign(fresh), { origin: `http://127.0.0.1:${fresh.invitation.port}` })
  json("access", "revoke", fresh.invitation.permission.id)
  await submit(fresh, 401)
  const { events } = json("access", "history", fresh.invitation.permission.scope.run)
  assert.ok(events.every((e) => e.action !== "retry"))
  assert.ok(
    events
      .filter((e) => e.action === "claim" && e.permission.scope.retry)
      .every((e) => e.permission.id === claimed.permission.id),
  )
}
