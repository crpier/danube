const encoder = new TextEncoder()
function requireWire(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid JSON")
}
export const limit = 1 << 20
// JSON.parse alone collapses duplicate fields. Inspect the string tokens, including
// escaped field names, before handing the result to the endpoint's schema.
export function parseJSON(input: string): unknown {
  requireWire(input.length <= limit && encoder.encode(input).length <= limit)
  const stack: Set<string>[] = []
  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (c === "{" || c === "[") {
      requireWire(stack.length < 64)
      stack.push(new Set())
    } else if (c === "}" || c === "]") stack.pop()
    else if (c === '"') {
      const start = i
      while (++i < input.length && input[i] !== '"') if (input[i] === "\\") i++
      let end = i + 1
      while (end < input.length && /\s/.test(input[end]!)) end++
      if (input[end] === ":") {
        const key = JSON.parse(input.slice(start, i + 1)) as string
        const names = stack.at(-1)
        requireWire(names && !names.has(key))
        names.add(key)
      }
    }
  }
  return JSON.parse(input)
}
