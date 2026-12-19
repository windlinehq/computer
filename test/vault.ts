import type { PluginContext, SecretMetadata } from "@windline/sdk";

export function vault() {
  const values = new Map<string, { metadata: SecretMetadata; value: string }>();
  const providers = ["vault"];
  let broken = false;
  const scopes = {
    providers: () => [...providers],
    async call(scope: string, provider: string, method: string, raw: unknown) {
      if (scope !== "secret@1" || provider !== "vault" || !providers.includes(provider)) throw new Error("Wrong provider");
      const input = raw as { id?: string; name?: string; value?: string; labels?: Record<string, string>; ifNotExists?: boolean };
      const existing = [...values.values()].find(entry => entry.metadata.name === input.name);
      if (method === "getMetadata") {
        return input.id
          ? values.get(input.id)?.metadata ?? null
          : existing?.metadata ?? null;
      }
      if (method === "put") {
        if (input.ifNotExists && existing) throw new Error("Already exists");
        const id = existing?.metadata.id ?? crypto.randomUUID();
        const metadata: SecretMetadata = {
          id,
          name: input.name!,
          provider,
          scope: { kind: "plugin", plugin: "windline-computer" },
          version: (existing?.metadata.version ?? 0) + 1,
          createdAt: existing?.metadata.createdAt ?? new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...(input.labels ? { labels: { ...input.labels } } : {}),
        };
        values.set(id, { metadata, value: input.value! });
        return metadata;
      }
      if (method === "get") {
        const entry = input.id ? values.get(input.id) : existing;
        if (!entry) throw Object.assign(new Error("Not found"), { code: "SECRET_NOT_FOUND" });
        return { metadata: entry.metadata, value: broken ? "truncated" : entry.value };
      }
      if (method === "delete") {
        const entry = input.id ? values.get(input.id) : existing;
        if (!entry) return { deleted: false };
        return { deleted: values.delete(entry.metadata.id) };
      }
      throw new Error("Unexpected credential operation.");
    },
  } as unknown as PluginContext["scopes"];
  return { values, providers, scopes, failVerification() { broken = true; } };
}
