// Copied from different-ai/openwork packages/types/src/den/desktop-policies.ts @ v0.18.79 (verbatim function bodies).
// Copied at v0.18.81: desktopConfigSchema and the schemas it reaches. At v0.18.82: desktopConfigSchema.
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only desktopConfigSchema and what it reaches are copied. No local stubs.
import { z } from "zod";

type DesktopPolicyDefinitionEntry = {
  id: string;
  name: string;
  teamLabel: string;
  description: string;
  userNotice: string;
  defaultValue: boolean;
} & (
  | { restrictedValue: boolean; group: "ai" | "tools" | "app" }
  | { restrictedValue: null; group: "display" }
);

export const desktopPolicyDefinitions = [
  {
    id: "allowCustomProviders",
    teamLabel: "Add AI providers",
    group: "ai",
    name: "Custom providers",
    description:
      "Allow users to add and use models that are not deployed through OpenWork Cloud.",
    userNotice:
      "Your organization administrator has disabled adding custom providers.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "allowLocalModels",
    teamLabel: "Use local models",
    group: "ai",
    name: "Local models (Ollama, LM Studio)",
    description: "Allow users to run models on their own computer with Ollama or LM Studio.",
    userNotice: "Your organization administrator has turned off local models.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "allowZenModel",
    teamLabel: "Use the free starter model",
    group: "ai",
    name: "Free starter model (Auto)",
    description: "Allow users to use OpenWork's free, rate-limited Auto model. OpenCode Zen models are retired and never offered.",
    userNotice: "Your administrator has turned off the free starter model.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "allowMultipleWorkspaces",
    teamLabel: "Create more workspaces",
    group: "app",
    name: "Multiple workspaces",
    description:
      "Allow users to create or configure more than one workspace on their machine.",
    userNotice:
      "Your organization administrator has restricted access to adding additional workspaces.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "allowControlSettings",
    teamLabel: "Change app settings",
    group: "app",
    name: "Control Settings",
    description: "Allow users to access and change the desktop app settings.",
    userNotice:
      "Your organization administrator has disabled changing desktop app settings.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "allowManageExtensions",
    teamLabel: "Add local tools, skills & MCP servers",
    group: "tools",
    name: "Manage Extensions",
    description: "Allow users to install and manage extensions locally.",
    userNotice:
      "Your organization administrator has disabled local extension management.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "allowBuiltInExtensions",
    teamLabel: "Use built-in extensions",
    group: "tools",
    name: "Built-in Extensions",
    description:
      "Allow users to see and use OpenWork's built-in extensions, including browser, image, and local-provider extensions.",
    userNotice:
      "Your organization administrator has disabled built-in OpenWork extensions.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "allowAlphaUpdates",
    teamLabel: "Try experimental updates",
    group: "app",
    name: "Alpha updates",
    description:
      "Allow users to opt into experimental Alpha desktop updates.",
    userNotice:
      "Your organization administrator has disabled Alpha desktop updates.",
    defaultValue: true,
    restrictedValue: false,
  },
  {
    id: "showWelcomePage",
    teamLabel: "Show welcome page",
    group: "display",
    name: "Welcome Page",
    description: "Show the Getting Started page to new users.",
    userNotice:
      "Your organization administrator has disabled the Getting Started page.",
    defaultValue: true,
    restrictedValue: null,
  },
] as const satisfies readonly DesktopPolicyDefinitionEntry[];

export type DesktopPolicyKey = (typeof desktopPolicyDefinitions)[number]["id"];

const desktopPolicyValueShape = Object.fromEntries(
  desktopPolicyDefinitions.map((definition) => [
    definition.id,
    z.boolean().optional(),
  ]),
) as { [key in DesktopPolicyKey]: z.ZodOptional<z.ZodBoolean> };

export const desktopPolicyValueSchema = z
  .object(desktopPolicyValueShape)
  .meta({ ref: "DenDesktopPolicyValue" });

export const onboardingPromptsSchema = z
  .array(z.string().trim().min(1).max(500))
  .min(2)
  .max(3);

export const onboardingPromptDescriptionsSchema = z
  .array(z.string().trim().max(120))
  .min(2)
  .max(3);

export const desktopExecutionPolicySchema = z.object({
  commands: z.enum(["allow", "deny"]).default("allow"),
  blockedCommands: z.array(z.string().trim().min(1).max(500)).max(100).default([]),
  browserOrigins: z.array(z.string().url().max(2048).refine((value) => {
    try {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
        && url.pathname === "/" && !url.search && !url.hash;
    } catch { return false; }
  }, "Use an HTTP or HTTPS site without a path, credentials, or query.")
    .transform((value) => new URL(value).origin)).max(100).optional(),
  blockBrowserUploads: z.boolean().default(false),
}).strict();

const effectiveDesktopExecutionPolicySchema = desktopExecutionPolicySchema.extend({
  blockedCommands: z.array(z.string().min(1).max(500)).default([]),
});

export const brandAccentColorValues = [
  "blue",
  "crimson",
  "cyan",
  "gold",
  "grass",
  "green",
  "indigo",
  "iris",
  "jade",
  "lime",
  "mint",
  "orange",
  "pink",
  "plum",
  "purple",
  "red",
  "ruby",
  "sky",
  "teal",
  "tomato",
  "violet",
  "yellow",
] as const;

export const desktopAgentPermissionsSchema = z
  .object({
    rules: z
      .array(
        z.object({
          action: z.string().min(1).max(64),
          resource: z.string().min(1).max(500),
          effect: z.enum(["allow", "ask", "deny"]),
          source: z.string().min(1).max(255),
        }),
      )
      .max(2_000),
  })
  .meta({ ref: "DenDesktopAgentPermissions" });

export const desktopConfigDefaultModelSchema = z
  .object({
    providerID: z.string().min(1).max(128),
    modelID: z.string().min(1).max(255),
    source: z.enum(["team", "organization"]),
    teamName: z.string().max(255).optional(),
  })
  .meta({ ref: "DenDesktopConfigDefaultModel" });

export const desktopBrowserUploadPermissionsSchema = z.object({
  enabled: z.boolean(),
  organizationId: z.string().min(1).max(255),
  memberId: z.string().min(1).max(255),
}).meta({ ref: "DenDesktopBrowserUploadPermissions" });

export const desktopManagedOpencodeConfigSchema = z.object({
  name: z.string().min(1).max(64),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.number().int().min(1),
  source: z.string().min(1).max(255),
  config: z.record(z.string(), z.unknown()),
  locked: z.boolean().optional(),
}).meta({ ref: "DenDesktopManagedOpencodeConfig" });

export const desktopUpdateModeSchema = z.enum(["in_app", "managed"]);

export const desktopUpdatePolicySchema = z.object({
  mode: desktopUpdateModeSchema,
  organizationId: z.string().min(1).max(255),
  memberId: z.string().min(1).max(255),
});

export const desktopConfigSchema = desktopPolicyValueSchema
  .extend({
    desktopUpdatePolicy: desktopUpdatePolicySchema.optional(),
    computerSharingIdentity: desktopUpdatePolicySchema.pick({ organizationId: true, memberId: true })
      .extend({ principalId: z.string().trim().min(1).max(255) }).optional(),
    execution: effectiveDesktopExecutionPolicySchema.optional(),
    allowedDesktopVersions: z
      .array(z.string().trim().min(1).max(32))
      .optional(),
    brandAppName: z.string().trim().min(1).max(64).optional(),
    brandLogoUrl: z.string().url().max(2048).optional(),
    brandIconUrl: z.string().url().max(2048).optional(),
    brandAccentColor: z.enum(brandAccentColorValues).optional(),
    automationsEnabled: z.boolean().optional(),
    desktopAutomationsEnabled: z.boolean().optional(),
    cloudAutomationsEnabled: z.boolean().optional(),
    dashboardEnabled: z.boolean().optional(),
    connectEnabled: z.boolean().optional(),
    opencodeV2Only: z.boolean().optional(),
    localProviderMirror: z.boolean().optional(),
    removeOpencodeZen: z.boolean().optional(),
    onboardingPrompts: onboardingPromptsSchema.optional(),
    onboardingPromptDescriptions: onboardingPromptDescriptionsSchema.optional(),
    agentPermissions: desktopAgentPermissionsSchema.optional(),
    privateValueLayers: z.unknown().optional(),
    browserUploadPermissions: desktopBrowserUploadPermissionsSchema.optional(),
    fileSendPermissions: desktopBrowserUploadPermissionsSchema.optional(),
    managedOpencodeConfig: desktopManagedOpencodeConfigSchema.optional(),
    defaultModel: desktopConfigDefaultModelSchema.optional(),
  })
  .meta({ ref: "DenDesktopConfig" });

// new code: the three brand fields of desktopConfigSchema's extend block.
export const desktopBrandFieldsSchema = z.object({
  brandLogoUrl: z.string().url().max(2048).optional(),
  brandIconUrl: z.string().url().max(2048).optional(),
  brandAccentColor: z.enum(brandAccentColorValues).optional(),
});
