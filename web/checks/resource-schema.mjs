import { z } from "zod"
import { writeFile } from "node:fs/promises"
import { resourceSchema } from "../src/resources.ts"
import { setupSchema } from "../src/setup.ts"

export const schema = {
  $id: "https://danube.example/contracts/resources.schema.json",
  title: "Danube resource snapshots, previews, commands, lookups and receipts",
  ...z.toJSONSchema(resourceSchema, { reused: "ref" }),
}
export const setup = {
  $id: "https://danube.example/contracts/setup.schema.json",
  title: "Danube initial setup commands and isolated recovery evidence",
  ...z.toJSONSchema(setupSchema, { reused: "ref" }),
}
if (import.meta.main) {
  await writeFile(
    new URL("../../spec/contracts/resources.schema.json", import.meta.url),
    JSON.stringify(schema, null, 2) + "\n",
  )
  await writeFile(
    new URL("../../spec/contracts/setup.schema.json", import.meta.url),
    JSON.stringify(setup, null, 2) + "\n",
  )
}
