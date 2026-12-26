import { expect, test } from "bun:test";
import type { CliIo, CliPrompts, PluginCliHost } from "@windline/sdk";
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import manifest from "../windline.json";

const corePath = resolve(import.meta.dir, "../../core/src/index.ts");
const available = await Bun.file(corePath).exists();
const { createPluginCliHost, startCore, terminalCliPrompts } = available ? await import(corePath) : {};
const promptPath = resolve(import.meta.dir, "../../core/src/cli-prompts.ts");
const { PromptCancelled } = available ? await import(promptPath) : {};
const setupTest = test.skipIf(!available);

const other = '[other-plugin]\nsetting = "keep"\n';
const existing = `[windline-computer]
defaultSource = "remote"
disabledProviders = ["blocked"]
timeoutMs = 13000
[windline-computer.sources.remote]
type = "vnc-desktop"
host = "existing-private.example"
passwordEnv = "EXISTING_PRIVATE_ENV"
[windline-computer.sources.lab]
type = "virtual-desktop"
[windline-computer.sources.blocked]
type = "local"
` + other;

async function fixture(initial: string, cliInvocation = true) {
  const tmp = await mkdtempDisposable(join(tmpdir(), "computer-setup-"));
  try {
    const plugins = join(tmp.path, "plugins");
    const config = join(tmp.path, "config.toml");
    await mkdir(plugins);
    await symlink(resolve(import.meta.dir, ".."), join(plugins, manifest.name), "dir");
    await writeFile(config, initial);
    const core = await startCore({ home: tmp.path, cliInvocation, log() {} });
    expect(core.rejected).toEqual([]);
    return {
      config,
      run: (args: string[], t: ReturnType<typeof terminal>) => core.runPlugin(manifest.name, args, t.host),
      async [Symbol.asyncDispose]() {
        try { await core.stop(); }
        finally { await tmp.remove(); }
      },
    };
  } catch (error) {
    await tmp.remove();
    throw error;
  }
}

function terminal(options: {
  choices?: string[];
  texts?: string[];
  confirm?: () => boolean | Promise<boolean>;
  interactive?: boolean;
  cancelText?: boolean;
} = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { out: line => out.push(line), err: line => err.push(line) };
  const prompts: CliPrompts = {
    ...(terminalCliPrompts as CliPrompts),
    async select(message, choices) {
      if (message === "Default desktop provider") {
        expect(choices.map(choice => choice.value)).not.toContain("blocked");
      }
      const value = options.choices?.shift();
      const selected = choices.find(choice => choice.value === value);
      if (!selected) throw new Error("Unexpected menu choice.");
      return selected.value;
    },
    async text(_, config) {
      if (options.cancelText) throw new PromptCancelled("Cancelled.");
      const value = options.texts?.shift();
      expect(value).toBeDefined();
      expect(config?.validate?.(value!)).toBeUndefined();
      return value!;
    },
    async confirm(_, initial) {
      expect(initial).toBe(false);
      return options.confirm?.() ?? false;
    },
    async password() { throw new Error("Unexpected password prompt."); },
  };
  const host: PluginCliHost = createPluginCliHost({ interactive: options.interactive ?? true, io, prompts });
  return { out, err, host };
}

setupTest("setup adds a first virtual provider and keeps the implicit shared desktop", async () => {
  await using app = await fixture(other);
  const t = terminal({ choices: ["setup", "add", "virtual-desktop"], texts: ["scratch", "", ""], confirm: () => true });
  expect(await app.run([], t)).toBe(0);
  expect(t.out.join("\n")).toContain("windline plugin reload computer");
  expect(Bun.TOML.parse(await readFile(app.config, "utf8"))).toEqual({
    "other-plugin": { setting: "keep" },
    "windline-computer": { providers: {
      local: { type: "local" },
      scratch: { type: "virtual-desktop", width: 1280, height: 800 },
    } },
  });
});

setupTest("setup adds an RDP provider to the legacy map without exposing addresses or references", async () => {
  await using app = await fixture(existing);
  const t = terminal({
    choices: ["add", "rdp", "passwordSecret"],
    texts: ["windows", "new-private.example", "", "secret:fixture-id:vault", "fixture-account", "fixture-domain", "1600", "900"],
    confirm: () => true,
  });
  expect(await app.run(["setup"], t)).toBe(0);
  const output = [...t.out, ...t.err].join("\n");
  expect(output).toContain("Omitted from preview");
  for (const part of ["existing-private", "EXISTING_PRIVATE_ENV", "new-private", "fixture-"]) {
    expect(output).not.toContain(part);
  }
  const expected = Bun.TOML.parse(existing) as { "windline-computer": { sources: Record<string, unknown> } };
  expected["windline-computer"].sources.windows = {
    type: "rdp", host: "new-private.example", port: 3389, passwordSecret: "secret:fixture-id:vault",
    username: "fixture-account", domain: "fixture-domain", width: 1600, height: 900,
  };
  expect(Bun.TOML.parse(await readFile(app.config, "utf8"))).toEqual(expected);
});

setupTest("setup selects an enabled default and saves only changed runtime settings", async () => {
  await using app = await fixture(existing);
  const t = terminal({ choices: ["defaults", "lab"], texts: ["84", "", "10000"], confirm: () => true });
  expect(await app.run(["setup"], t)).toBe(0);
  const expected = Bun.TOML.parse(existing) as { "windline-computer": Record<string, unknown> };
  Object.assign(expected["windline-computer"], { defaultProvider: "lab", screenshotQuality: 84, idleTimeoutMs: 10000 });
  expect(Bun.TOML.parse(await readFile(app.config, "utf8"))).toEqual(expected);
  expect(t.out.join("\n")).not.toContain("EXISTING_PRIVATE_ENV");
});

setupTest("setup avoids writes on No, cancellation, a pipe or JSON arguments", async () => {
  await using app = await fixture(other);
  const pipe = terminal({ interactive: false });
  expect(await app.run(["setup"], pipe)).toBe(2);
  expect(await app.run(["setup", "--json"], pipe)).toBe(2);
  expect(pipe.out).toEqual([]);
  expect(await app.run(["setup", "--help"], pipe)).toBe(0);
  expect(pipe.out.join("\n")).toContain("interactive terminal");
  expect(await app.run(["setup"], terminal({ choices: ["add"], cancelText: true }))).toBe(130);
  expect(await app.run(["setup"], terminal({
    choices: ["add", "local", "xdotool"], texts: ["host-display", ":1"],
  }))).toBe(0);
  expect(await readFile(app.config, "utf8")).toBe(other);
});

setupTest("setup without a protected config capability guides manual setup", async () => {
  await using app = await fixture(other, false);
  const t = terminal({ choices: ["add"] });
  expect(await app.run(["setup"], t)).toBe(0);
  expect(t.out.join("\n")).toContain("windline config path");
  expect(await readFile(app.config, "utf8")).toBe(other);
});

setupTest("setup leaves a competing provider edit in place", async () => {
  await using app = await fixture(existing);
  const updated = existing.replace("existing-private.example", "revised.example");
  const t = terminal({
    choices: ["add", "vnc", "none"], texts: ["secondary", "new-private.example", ""],
    async confirm() {
      await writeFile(app.config, updated);
      return true;
    },
  });
  expect(await app.run(["setup"], t)).toBe(1);
  expect(t.err.join("\n")).toContain("configuration changed");
  expect(await readFile(app.config, "utf8")).toBe(updated);
});
