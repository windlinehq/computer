import type { CliDocSpec, CliPrompts, ConfigPatch, ConfigRecord, PluginRunInvocation } from "@windline/sdk";
import manifest from "../windline.json";
import { resolveConfig } from "./config.js";
import type { Source } from "./types.js";

type SetupInvocation = PluginRunInvocation & {
  readonly setupConfig?: { patch(input: ConfigPatch): Promise<void> };
};

const doc: CliDocSpec = {
  title: "Windline Computer",
  command: "windline plugin computer",
  sections: [{ title: "Desktop providers", commands: [
    { name: "setup", hint: "Add a desktop provider or configure defaults", tip: "Requires an interactive terminal." },
  ] }],
};

const providerTypes = [
  { value: "virtual-desktop", label: "Virtual desktop", hint: "Private Xvfb display on the Windline host" },
  { value: "local", label: "Local desktop", hint: "Shared graphical session on the Windline host" },
  { value: "vnc", label: "VNC", hint: "Use a trusted tunnel or isolated network" },
  { value: "rdp", label: "RDP", hint: "Use FreeRDP with an existing password reference" },
] as const;

const defs = manifest.config.$defs;
const patterns = {
  name: new RegExp(defs.name.pattern),
  host: new RegExp(defs.host.pattern),
  display: new RegExp(defs.local.properties.display.pattern),
  env: new RegExp(defs.env.pattern),
  secret: new RegExp(defs.secret.pattern),
  account: new RegExp(defs.account.pattern),
};

async function boundedNumber(prompts: CliPrompts, label: string, minimum: number, maximum: number, current: number) {
  const input = await prompts.text(`${label} (blank keeps ${current})`, {
    allowEmpty: true,
    validate: value => !value || (/^\d+$/.test(value) && Number(value) >= minimum && Number(value) <= maximum)
      ? undefined : `Enter an integer from ${minimum} to ${maximum}.`,
  });
  return input ? Number(input) : current;
}

async function resolution(prompts: CliPrompts) {
  const { width, height } = defs.virtual.properties;
  return {
    width: await boundedNumber(prompts, "Width in pixels", width.minimum, width.maximum, 1280),
    height: await boundedNumber(prompts, "Height in pixels", height.minimum, height.maximum, 800),
  };
}

const credentialChoices = [
  { value: "passwordSecret", label: "An existing Windline secret" },
  { value: "passwordEnv", label: "A host environment variable" },
] as const;

async function passwordReference(prompts: CliPrompts, allowNone: boolean) {
  const choice = await prompts.select("Where is the desktop password stored?", allowNone
    ? [...credentialChoices, { value: "none", label: "This VNC server allows unauthenticated access" }] as const
    : credentialChoices);
  if (choice === "none") return {};
  if (choice === "passwordEnv") {
    const passwordEnv = await prompts.text("Environment variable name holding the password", {
      validate: value => patterns.env.test(value) ? undefined : "Enter a valid environment variable name.",
    });
    return { passwordEnv };
  }
  const passwordSecret = await prompts.text("Existing secret ID or secret:<id>:<provider>", {
    validate: value => patterns.secret.test(value) ? undefined : "Enter an existing secret reference.",
  });
  return { passwordSecret };
}

async function account(prompts: CliPrompts, label: string, optional = false) {
  return prompts.text(label, {
    allowEmpty: optional,
    validate: value => (optional && !value) || (value.length <= defs.account.maxLength && patterns.account.test(value))
      ? undefined : "Enter an account value of 1 to 256 characters without control characters.",
  });
}

async function provider(prompts: CliPrompts, type: Source["type"]): Promise<Source> {
  if (type === "virtual-desktop") return { type, ...await resolution(prompts) };
  if (type === "local") {
    const input = await prompts.select("Desktop input driver", [
      { value: "auto", label: "Automatic" },
      { value: "xdotool", label: "xdotool (X11)" },
      { value: "ydotool", label: "ydotool (host seat)" },
    ] as const);
    const display = input === "ydotool" ? "" : await prompts.text("Explicit X11 display (optional)", {
      allowEmpty: true,
      validate: value => !value || patterns.display.test(value) ? undefined : "Use an X11 display such as :1.",
    });
    return { type, ...(input !== "auto" && { input }), ...(display && { display }) };
  }
  const host = await prompts.text("Desktop host name or IP address", {
    validate: value => value.length <= defs.host.maxLength && patterns.host.test(value)
      ? undefined : "Enter a host name or IP address without a URL or port.",
  });
  const port = await boundedNumber(prompts, "Desktop port", defs.port.minimum, defs.port.maximum, type === "vnc" ? 5900 : 3389);
  const password = await passwordReference(prompts, type === "vnc");
  if (type === "vnc") {
    const username = Object.keys(password).length ? await account(prompts, "VNC username (optional)", true) : "";
    return { type, host, port, ...password, ...(username && { username }) };
  }
  const username = await account(prompts, "RDP username");
  const domain = await account(prompts, "Windows domain (optional)", true);
  return { type, host, port, username, ...password, ...(domain && { domain }), ...await resolution(prompts) };
}

const reload = "Run windline plugin reload computer to apply provider changes, or start the runtime.";
const userError = "Run setup from the local Windline CLI.";
const denied = "Permission denied.";

async function addProvider({ cli, context, setupConfig, token }: SetupInvocation & { cli: NonNullable<SetupInvocation["cli"]> }) {
  const { io, prompts } = cli;
  if (!setupConfig) {
    io.out("Update Windline Core to add a provider here. You can also add it under windline-computer.providers in config.toml.");
    io.out("Run windline config path to find the file. Use the sources table if your configuration uses that legacy key.");
    io.out("See the Computer README for local, virtual desktop, VNC and RDP examples. " + reload);
    return 0;
  }
  if (!(await context.config.describe(token, context.name)).writable) throw new Error(denied);
  const values = context.config.get();
  const key = values.sources === undefined ? "providers" : "sources";
  const existing = (values[key] ?? { local: { type: "local" } }) as ConfigRecord;
  if (Object.keys(existing).length >= defs.providers.maxProperties) {
    io.err("The provider map already has 32 entries. Edit config.toml before adding another.");
    return 1;
  }
  const name = await prompts.text("New desktop provider name", {
    validate: value => !patterns.name.test(value) ? "Start with a letter or digit. Use up to 64 letters, digits, dots, underscores or hyphens."
      : Object.hasOwn(existing, value) ? "That provider name is already configured." : undefined,
  });
  const type = await prompts.select("What kind of desktop do you want to configure?", providerTypes);
  if (type === "vnc") io.out("VNC traffic is unencrypted. Use a trusted tunnel or isolated network.");
  if (type === "vnc" || type === "rdp") io.out("Enter a reference for any password. Keep the password itself out of setup.");
  const source = await provider(prompts, type);
  const previous = resolveConfig(values);
  const entries = { ...existing, [name]: source };
  // Keep the old effective default even if the new name sorts before it. The
  // implicit local-desktop alias becomes explicit local when a map is added.
  const patch: Record<string, ConfigRecord | string> = { [key]: entries };
  const configuredDefault = values.defaultProvider ?? values.defaultSource;
  if (values[key] === undefined && configuredDefault === "local-desktop") {
    patch.defaultProvider = previous.defaultSource;
  } else if (resolveConfig({ ...values, ...patch }).defaultSource !== previous.defaultSource) {
    patch.defaultProvider = previous.defaultSource;
  }

  io.out(cli.keyValues([
    ["Add provider", name],
    ["Desktop type", providerTypes.find(choice => choice.value === type)!.label],
    ["Availability", "Enabled after reload"],
    ["Default provider", previous.defaultSource],
    ["Connection details", "Omitted from preview"],
  ]));
  if (values[key] === undefined) io.out("The provider list will also include the existing shared local desktop.");
  if (!await prompts.confirm("Save this desktop provider?", false)) return 0;
  await setupConfig.patch(patch);
  io.out("Saved. " + reload);
  io.out("After reload, run windline plugin computer setup to choose the new provider as the default.");
  return 0;
}

async function setDefaults({ cli, context, token }: PluginRunInvocation & { cli: NonNullable<PluginRunInvocation["cli"]> }) {
  const { io, prompts } = cli;
  const current = await context.config.describe(token, context.name);
  if (!current.writable) throw new Error(denied);
  const active = resolveConfig(context.config.get());
  const enabled = Object.keys(active.sources).sort();
  const choices = [
    { value: "", label: `Keep current default (${active.defaultSource})` },
    ...enabled.filter(name => name !== active.defaultSource).map(name => ({ value: name, hint: active.sources[name].type })),
  ];
  if (!enabled.length) io.out("All desktop providers are disabled. Enable a provider in the Computer config view or config.toml.");
  const selected = choices.length > 1 ? await prompts.select("Default desktop provider", choices) : "";
  const fields = [
    ["screenshotQuality", "Screenshot quality"],
    ["timeoutMs", "Tool timeout in milliseconds"],
    ["idleTimeoutMs", "Idle disconnect in milliseconds"],
  ] as const;
  const patch: Record<string, string | number> = {};
  if (selected) patch.defaultProvider = selected;
  for (const [key, label] of fields) {
    const { minimum, maximum } = manifest.config.properties[key];
    const value = await boundedNumber(prompts, label, minimum, maximum, active[key]);
    if (value !== active[key]) patch[key] = value;
  }
  if (!Object.keys(patch).length) {
    io.out("No changes to save.");
    return 0;
  }

  io.out(cli.keyValues([
    ["Default provider", selected || active.defaultSource],
    ...fields.map(([key, label]) => [label, String(patch[key] ?? active[key])] as const),
  ]));
  if (!await prompts.confirm("Save these desktop defaults?", false)) return 0;
  await context.config.patch(token, context.name, current.revision, patch);
  io.out("Saved. Changes apply when the runtime reads config.toml. If needed, run windline plugin reload computer.");
  return 0;
}

export async function run(invocation: SetupInvocation) {
  const { args: input, cli, userId } = invocation;
  if (!cli) throw new Error("Update Windline Core to use Computer setup.");
  const { prompts, io } = cli;
  try {
    const help = cli.parseHelpTopic(input, doc);
    if (help) {
      const message = cli.renderHelp(doc, help);
      if (!message) return cli.printUsageError("Unknown help topic.", doc);
      io.out(message);
      return 0;
    }
    const args = input.length || !cli.interactive ? input : await cli.browseMenu(doc);
    if (!args) return 0;
    if (args.length !== 1 || args[0] !== "setup") return cli.printUsageError("Choose setup or help.", doc);
    if (!cli.interactive) return cli.printUsageError("Computer setup requires an interactive terminal.", doc, ["setup"]);
    if (userId !== "root") throw new Error(userError);

    const action = await prompts.select("What do you want to set up?", [
      { value: "defaults", label: "Choose a default provider and tune tool settings" },
      { value: "add", label: "Add a desktop provider" },
    ] as const);
    return action === "add" ? await addProvider({ ...invocation, cli }) : await setDefaults({ ...invocation, cli });
  } catch (error) {
    if (cli.isCancelled(error)) return cli.printError(error);
    const message = error instanceof Error ? error.message : "";
    return cli.printError(new Error(/revision is stale|changed during the edit/i.test(message)
      ? "Computer configuration changed during setup. Run setup again."
      : [userError, denied].includes(message) ? message : "Computer setup could not complete. Check config.toml and rerun setup."));
  }
}
