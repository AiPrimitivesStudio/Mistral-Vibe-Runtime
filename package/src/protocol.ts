import { z } from "zod"

export const Catalog = z.object({
  type: z.literal("catalog"),
  version: z.string(),
  source: z.enum(["remote", "cache", "local"]).optional(),
  // Where the per-model `price` entries came from: fetched live on this probe,
  // the bridge's last-good disk cache, or never fetched. Absent in catalogs
  // stored before prices existed.
  prices_source: z.enum(["remote", "cache", "none"]).optional(),
  models: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      context: z.number().nonnegative(),
      output: z.number().nonnegative(),
      images: z.boolean(),
      efforts: z.array(z.string()),
      authenticated: z.boolean(),
      hidden: z.boolean().optional(),
      // False marks an entry the bridge merged from the account's own
      // /v1/models list; the plan's curated entries carry no flag at all.
      curated: z.boolean().optional(),
      // Live USD-per-1M-token price fetched by the bridge (models.dev, mirroring
      // mistral.ai/pricing), matched by id or catalog alias. Absent when the
      // model has no known live price - never a static fallback.
      price: z
        .object({
          input: z.number().nonnegative(),
          output: z.number().nonnegative(),
          cache_read: z.number().nonnegative().optional(),
          cache_write: z.number().nonnegative().optional(),
        })
        .optional(),
    }),
  ),
})
export type Catalog = z.infer<typeof Catalog>

export const Event = z.discriminatedUnion("type", [
  Catalog,
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("reasoning"), text: z.string() }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
    status: z.number().optional(),
    // Allowlisted rate-limit response headers (retry-after, x-ratelimit-*,
    // ...) forwarded by the bridge so OpenCode's retry layer can honor the
    // provider's own delay. Lowercased names, verbatim string values.
    headers: z.record(z.string(), z.string()).optional(),
    url: z.string().optional(),
  }),
  // Terminal answer to a {"type": "budget"} request: the Vibe plan budget
  // snapshot (usage_percentage out of initial_budget), with currency and the
  // reset instant passed through verbatim when the API provides them. The
  // optional windows array carries the per-window figures (name, amount,
  // usage_percentage required; used/counts_for/included/resets_at optional):
  // absent in events from pre-windows bridges and stored events, so it stays
  // optional; window names are carried verbatim, never interpreted. The
  // optional identity carries the signed-in session's DISPLAY identity
  // (email/name, decoded by the bridge from the ID token's claims through the
  // CLI's own credential machinery): display data only, never an
  // authorization decision; absent for API-key credentials (no ID token) and
  // pre-identity bridges, and malformed values fail the parse instead of
  // being silently dropped.
  z.object({
    type: z.literal("budget"),
    usage_percentage: z.number(),
    initial_budget: z.number(),
    currency: z.string().optional(),
    reset_at: z.union([z.string(), z.number()]).optional(),
    identity: z
      .object({
        email: z.string().optional(),
        name: z.string().optional(),
      })
      .optional(),
    windows: z
      .array(
        z.object({
          name: z.string(),
          // A null amount is the API's unavailable-limit semantics for that
          // window (issue #47): accepted and carried through verbatim, never
          // invented as a numeric limit. A missing amount still fails.
          amount: z.number().nullable(),
          usage_percentage: z.number(),
          used: z.number().optional(),
          counts_for: z.string().optional(),
          included: z.boolean().optional(),
          resets_at: z.union([z.string(), z.number()]).optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    type: z.literal("result"),
    parts: z.array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("reasoning"),
          content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
        }),
        z.object({
          type: z.literal("tool_call"),
          id: z.string(),
          name: z.string(),
          arguments_json: z.string(),
        }),
      ]),
    ),
    finish_reason: z.enum(["stop", "tool_call", "length", "content_filter", "other"]),
    usage: z.object({
      input_tokens: z.number(),
      output_tokens: z.number(),
      cached_input_tokens: z.number(),
      cache_write_tokens: z.number(),
      reasoning_tokens: z.number(),
    }),
  }),
])
export type Event = z.infer<typeof Event>
