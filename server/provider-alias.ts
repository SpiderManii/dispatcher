// Names the registry may use for a Paseo provider id, e.g. to tell two accounts of one provider apart when one of
// them is Paseo's built-in provider (a provider can't extend a built-in one, and an ACP copy would lose its usage
// source and modes). The plugin speaks the alias and translates at the edge: toPaseo when launching, fromPaseo when
// reading an agent or the provider catalog back. Empty by default: every id passes through unchanged. Kept pure.

/** Alias → Paseo provider id, e.g. `{ "antigravity-work": "antigravity" }`. */
const TO_PASEO: Readonly<Record<string, string>> = {};
const FROM_PASEO: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(TO_PASEO).map(([alias, id]) => [id, alias]),
);

function swapId(reference: string, table: Readonly<Record<string, string>>): string {
  const slash = reference.indexOf("/");
  const id = slash < 0 ? reference : reference.slice(0, slash);
  const mapped = table[id];
  return mapped ? mapped + reference.slice(id.length) : reference;
}

/** `<alias>/<model>` → `<Paseo id>/<model>`, the id Paseo launches. */
export function toPaseo(reference: string): string {
  return swapId(reference, TO_PASEO);
}

/** `<Paseo id>/<model>` → `<alias>/<model>`, the name the plugin and its users use. */
export function fromPaseo<T extends string | null | undefined>(reference: T): T {
  return (typeof reference === "string" ? swapId(reference, FROM_PASEO) : reference) as T;
}

/** An agent's `provider/model` under the plugin's names: the model tells an account's Gemini pool from its Claude one. */
export function agentProvider(agent: { provider?: string | null; model?: string | null }): string {
  const provider = agent.provider ?? "";
  return fromPaseo(agent.model && provider && !provider.includes("/") ? `${provider}/${agent.model}` : provider);
}
