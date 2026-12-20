import { createHash } from "node:crypto";
import type { PluginContext, SecretMetadata } from "@windline/sdk";
import type { Source } from "./types.js";

export interface ManagedCredential {
  provider: string;
  metadata: SecretMetadata;
}

export interface ManagedCredentialValue extends ManagedCredential {
  value: unknown;
}

export function credentialBinding(source: Source) {
  if (source.type !== "rdp" && source.type !== "vnc") throw new Error("A managed password is unavailable for this provider.");
  return createHash("sha256").update(JSON.stringify([
    source.type, source.host, source.port, source.username, source.type === "rdp" && source.domain,
  ])).digest("hex");
}

export function credentialName(providerName: string) {
  const suffix = createHash("sha256").update(providerName).digest("hex").slice(0, 32);
  return `windline-computer-password-${suffix}`;
}

function metadata(value: unknown): value is SecretMetadata {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<SecretMetadata>;
  return typeof item.id === "string" && typeof item.name === "string" && typeof item.provider === "string";
}

function isNotFound(error: unknown) {
  return !!error && typeof error === "object" && (error as { code?: unknown }).code === "SECRET_NOT_FOUND";
}

export async function findCredentialMetadata(context: PluginContext, name: string): Promise<ManagedCredential | undefined> {
  const providers = context.scopes.providers("secret@1");
  const results = await Promise.all(providers.map(async (provider): Promise<ManagedCredential | undefined> => {
    let result: unknown;
    try {
      result = await context.scopes.call("secret@1", provider, "getMetadata", { name });
    } catch {
      throw new Error("Could not check saved desktop credentials.");
    }
    if (result !== null && result !== undefined) {
      if (!metadata(result)) throw new Error("Could not check saved desktop credentials.");
      return { provider, metadata: result };
    }
    return undefined;
  }));
  const matches = results.filter((entry): entry is ManagedCredential => entry !== undefined);
  if (matches.length > 1) throw new Error("More than one saved desktop credential exists.");
  return matches[0];
}

/** Read a named plugin-scoped credential without requiring metadata/list access. */
export async function readNamedCredential(context: PluginContext, name: string): Promise<ManagedCredentialValue | undefined> {
  const providers = context.scopes.providers("secret@1");
  const results = await Promise.all(providers.map(async (provider): Promise<ManagedCredentialValue | undefined> => {
    let result: unknown;
    try {
      result = await context.scopes.call("secret@1", provider, "get", { name });
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw new Error("Could not read saved desktop credentials.");
    }
    if (!result || typeof result !== "object") throw new Error("Could not read saved desktop credentials.");
    const item = result as { metadata?: unknown; value?: unknown };
    if (!metadata(item.metadata) || item.value === undefined) throw new Error("Could not read saved desktop credentials.");
    return { provider, metadata: item.metadata, value: item.value };
  }));
  const matches = results.filter((entry): entry is ManagedCredentialValue => entry !== undefined);
  if (matches.length > 1) throw new Error("More than one saved desktop credential exists.");
  return matches[0];
}

export async function saveCredential(
  context: PluginContext,
  provider: string,
  name: string,
  value: string,
  binding: string,
) {
  try {
    const result = await context.scopes.call("secret@1", provider, "put", {
      name,
      value,
      description: "Windline Computer remote desktop password",
      labels: { windlineBinding: binding },
    });
    if (!metadata(result)) throw new Error();
    return result;
  } catch {
    throw new Error("Could not save the desktop password. Check secret provider access.");
  }
}

export async function readCredential(context: PluginContext, provider: string, id: string) {
  try {
    const result = await context.scopes.call("secret@1", provider, "get", { id }) as { value?: unknown };
    return result?.value;
  } catch {
    throw new Error("Could not read the saved desktop password.");
  }
}

export async function removeCredential(context: PluginContext, provider: string, id: string) {
  try {
    await context.scopes.call("secret@1", provider, "delete", { id });
  } catch {
    throw new Error("Could not remove the saved desktop password.");
  }
}

export async function removeNamedCredential(context: PluginContext, name: string) {
  await Promise.all(context.scopes.providers("secret@1").map(async (provider) => {
    try {
      await context.scopes.call("secret@1", provider, "delete", { name });
    } catch (error) {
      if (isNotFound(error)) return;
      throw new Error("Could not remove the saved desktop password.");
    }
  }));
}
