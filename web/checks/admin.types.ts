import type { AdminAction, AdminData } from "../src/admin"
import type { SetupSource, SetupCommand, SetupRef, RecoveryView } from "../src/setup"

declare const source: SetupSource
declare const command: SetupCommand
declare const ref: SetupRef
declare const recovery: RecoveryView
declare const credential: AdminData<"credentials">

source.lookup(ref)
// @ts-expect-error Checking a receipt never transmits the operation again.
source.lookup(command)
// @ts-expect-error A lookup reference cannot issue a command.
source.submit(ref)
// @ts-expect-error Recovery checks cannot reopen dispatch.
recovery.dispatch = true
// @ts-expect-error Browser metadata does not carry credential values.
credential.value
// @ts-expect-error Binding rotation needs the reviewed revision.
const rotate: AdminAction = { operation: "rotateBinding", orgId: "o1", target: "qa-copy" }
// @ts-expect-error A copy observation is scoped to the precise receipt.
const observe: AdminAction = { operation: "observeCopy", orgId: "o1", target: "t21" }
// @ts-expect-error A delegated grant requires a specific subject.
const logs: AdminAction = { operation: "grantLogs", orgId: "o1", target: "validate", delegation: "d4" }
