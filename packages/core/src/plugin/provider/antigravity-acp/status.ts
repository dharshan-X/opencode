export * as AntigravityStatus from "./status.js"

import { Effect, Queue, Semaphore, Stream, SubscriptionRef } from "effect"
import type { AntigravityIO } from "./io.js"
import { AntigravityProbe } from "./probe.js"

type Ready = {
  readonly type: "ready"
  readonly probe: AntigravityProbe.Result
  readonly stamp?: string
}

export type State =
  | { readonly type: "checking" }
  | { readonly type: "missing" }
  | { readonly type: "needs_auth"; readonly message: string }
  | { readonly type: "failed"; readonly message: string }
  | Ready

export interface Interface {
  readonly state: SubscriptionRef.SubscriptionRef<State>
  readonly updates: Stream.Stream<Ready>
  readonly refresh: () => Effect.Effect<void>
  readonly report: (next: State) => Effect.Effect<void>
}

export const make = Effect.fn("AntigravityStatus.make")(function* (
  io: AntigravityIO.Interface,
  directory: string,
) {
  const state = yield* SubscriptionRef.make<State>({ type: "checking" })
  const lock = yield* Semaphore.make(1)
  const updates = yield* Queue.unbounded<Ready>()

  const publish = Effect.fnUntraced(function* (next: State) {
    yield* SubscriptionRef.set(state, next)
    if (next.type === "ready") yield* Queue.offer(updates, next)
  })

  const refresh = Effect.fn("AntigravityStatus.refresh")(function* () {
    const executable = io.which()
    if (!executable) {
      yield* SubscriptionRef.set(state, { type: "missing" })
      return
    }
    const stamp = yield* Effect.promise(() => io.stamp(executable))
    const outcome = yield* AntigravityProbe.run({ io, executable, cwd: directory })
    if (outcome.type === "ready") {
      yield* publish({ type: "ready", probe: outcome.result, stamp })
      return
    }
    if (outcome.type === "needs_auth") {
      yield* publish({ type: "needs_auth", message: outcome.message })
      return
    }
    yield* publish({ type: "failed", message: outcome.message })
  }, lock.withPermit)

  return {
    state,
    updates: Stream.fromQueue(updates),
    refresh,
    report: publish,
  } satisfies Interface
})
