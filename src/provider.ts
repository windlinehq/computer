import type { PluginContext, ToolInvocationRequest, ToolResult, ToolRunRecord, ToolSpec, ToolsScopeProvider } from "@windline/sdk";
import { catalog } from "./catalog.js";
import { type Desktops, failure } from "./desktops.js";
import type { Config } from "./types.js";

export function tools(context: PluginContext, current: () => Config, desktops: Desktops) {
  const records = new Map<string, ToolRunRecord>();
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const finished: string[] = [];
  let closed = false;
  let entries: ReturnType<typeof catalog>;
  let catalogKey: string;

  function available(config: Config) {
    const key = JSON.stringify([
      config.defaultSource,
      !!config.implicitLocal,
      Object.entries(config.sources).map(([name, source]) => [name, source.type]),
    ]);
    if (catalogKey !== key) {
      entries = catalog(config);
      catalogKey = key;
    }
    return entries;
  }

  function allowed(caller: string, record: ToolRunRecord, action: "read" | "manage") {
    return caller === record.caller || context.permissions.check({ principal: caller, permission: "tools.runs." + action }).allowed;
  }

  async function invoke(caller: string, request: ToolInvocationRequest): Promise<ToolResult> {
    if (closed) return failure("TOOL_PROVIDER_UNLOADED", "Computer is stopping.");
    const invalid = (text: string) => failure("TOOL_INVALID_INPUT", text);
    if (!request || typeof request.callId !== "string" || !request.callId) return invalid("Missing call ID.");
    const { name, callId, timeoutMs, sessionId, projectId, workspaceDir, runId } = request;
    const config = current();
    const entry = available(config).get(name);
    if (!entry) return failure("TOOL_NOT_FOUND", "Unknown computer tool.");
    let ownerUserId = request.ownerUserId;
    if (request.delegation !== undefined) {
      try {
        const identity = context.tokens.verifyDelegation(request.delegation, { expectedPlugin: context.name });
        if (ownerUserId !== undefined && ownerUserId !== identity.userId) throw new Error();
        ownerUserId = identity.userId;
      } catch {
        return failure("TOOL_PERMISSION_DENIED", "Invalid delegation.");
      }
    }
    let input: unknown;
    try { input = structuredClone(request.input); }
    catch { return invalid("Expected JSON input."); }
    if (!entry.validate(input) || (request.signal !== undefined && !(request.signal instanceof AbortSignal)) ||
        [ownerUserId, sessionId, projectId, workspaceDir, runId].some(v => v !== undefined && typeof v !== "string") ||
        (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)))
      return invalid(`Invalid input for ${name}. Check its schema.`);
    if (name === "start") {
      if (input.source && input.provider) return invalid("Choose either provider or source.");
      if (input.fresh && input.id) return invalid("Choose either fresh or an existing id.");
      if (!input.source && !input.provider && !Object.hasOwn(config.sources, config.defaultSource))
        return invalid("Choose an enabled provider.");
    }
    if (records.has(callId)) return invalid("Call ID already used.");

    const owner = JSON.stringify([caller, ownerUserId, sessionId]);
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    const done = Promise.withResolvers<void>();
    const now = new Date().toISOString();
    const record: ToolRunRecord = {
      provider: context.name, toolName: name, callId, caller, ownerUserId, sessionId, runId,
      status: "running", startedAt: now, updatedAt: now,
      input: input.events ? { eventCount: input.events.length } : input,
    };
    records.set(callId, record);
    active.set(callId, { controller, done: done.promise });
    const timer = setTimeout(() => controller.abort("timeout"), Math.min(timeoutMs ?? config.timeoutMs, config.timeoutMs));
    try {
      let result: ToolResult;
      try {
        result = await desktops.execute(owner, name, input, config, signal);
        signal.throwIfAborted();
      } catch {
        result = !signal.aborted ? failure("TOOL_EXECUTION_ERROR", "Computer operation failed.")
          : closed ? failure("TOOL_PROVIDER_UNLOADED", "Computer stopped.", true)
          : controller.signal.reason === "timeout" ? failure("TOOL_TIMEOUT", "Computer operation timed out.", true)
          : failure("TOOL_ABORTED", "Computer operation cancelled.", true);
      }
      record.status = result.cancelled ? "aborted" : result.isError ? "failed" : "completed";
      record.errorCode = result.errorCode;
      record.updatedAt = record.finishedAt = new Date().toISOString();
      // Screenshots go only to the direct caller.
      record.result = structuredClone({ ...result, content: result.content.filter(part => part.type !== "image") });
      return result;
    } finally {
      clearTimeout(timer);
      active.delete(callId);
      finished.push(callId);
      if (finished.length > 256) records.delete(finished.shift()!);
      done.resolve();
    }
  }

  const scope: ToolsScopeProvider = {
    listTools: (_, f) => {
      const result: ToolSpec[] = [];
      for (const { spec } of available(current()).values()) {
        if ((!f?.prefix || spec.name.startsWith(f.prefix)) && (!f?.names || f.names.includes(spec.name)) &&
            (!f?.tags || f.tags.every(tag => spec.tags?.includes(tag)))) {
          result.push(structuredClone(spec));
        }
      }
      return result;
    },
    getTool: (_, name) => {
      const entry = available(current()).get(name);
      return entry ? structuredClone(entry.spec) : null;
    },
    invokeTool: (call, request) => invoke(call.caller, request),
    cancelToolRun({ caller }, id) {
      const run = active.get(id);
      if (!run || !allowed(caller, records.get(id)!, "manage")) return false;
      run.controller.abort();
      return true;
    },
    getToolRun({ caller }, id) {
      const record = records.get(id);
      return record && allowed(caller, record, "read") ? structuredClone(record) : null;
    },
    listToolRuns({ caller }, f) {
      return structuredClone([...records.values()].reverse().filter(r =>
        allowed(caller, r, "read") && (!f?.sessionId || f.sessionId === r.sessionId) &&
        (!f?.runId || f.runId === r.runId) && (!f?.toolName || f.toolName === r.toolName) &&
        (!f?.status || f.status === r.status)).slice(0, Math.max(0, f?.limit ?? 100)));
    },
  };
  return {
    scope,
    async close() {
      closed = true;
      const pending = [...active.values()];
      for (const call of pending) call.controller.abort();
      await Promise.all(pending.map(call => call.done));
      await desktops.close();
      records.clear();
    },
  };
}
