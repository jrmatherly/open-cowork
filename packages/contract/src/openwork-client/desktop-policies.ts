// Copied from different-ai/openwork packages/types/src/den/desktop-policies.ts @ v0.18.79 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the onboarding prompt, browser upload permission and brand field schemas are copied. No local stubs.
import { z } from "zod";

export const onboardingPromptsSchema = z
  .array(z.string().trim().min(1).max(500))
  .min(2)
  .max(3);

export const onboardingPromptDescriptionsSchema = z
  .array(z.string().trim().max(120))
  .min(2)
  .max(3);

export const desktopBrowserUploadPermissionsSchema = z.object({
  enabled: z.boolean(),
  organizationId: z.string().min(1).max(255),
  memberId: z.string().min(1).max(255),
}).meta({ ref: "DenDesktopBrowserUploadPermissions" });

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

// new code: the three brand fields of desktopConfigSchema's extend block.
export const desktopBrandFieldsSchema = z.object({
  brandLogoUrl: z.string().url().max(2048).optional(),
  brandIconUrl: z.string().url().max(2048).optional(),
  brandAccentColor: z.enum(brandAccentColorValues).optional(),
});
