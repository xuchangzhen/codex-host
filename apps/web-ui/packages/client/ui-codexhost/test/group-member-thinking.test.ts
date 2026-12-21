import { describe, expect, it } from "vitest";
import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  type GroupMemberConfigSnapshot,
  type HarnessModelCatalog,
} from "@codexhost/shared-contracts";
import type { ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import {
  resolveHarnessDefaultModelLabel,
  resolveThinkingEfforts,
} from "../src/client/groups/GroupEditorModal.tsx";
import { resolveThinkingOptionsForSnapshot } from "../src/client/groups/GroupMemberManagement.tsx";
import { en as rolesEn, zh as rolesZh, type RolesLocaleKey } from "../src/client/roles/locales.ts";
import { resolveRoleThinkingEfforts } from "../src/client/roles/RoleEditorDrawer.tsx";
import {
  formatRoleThinkingEffortLabel,
  nextThinkingOptionIdForModelChange,
  resolveDefaultRoleModelLabel,
} from "../src/client/roles/role-thinking.ts";

const modelRef = (id: string) => harnessModelRefSchema.parse({ id });
const effortId = (id: string) => harnessThinkingOptionIdSchema.parse(id);

function makeSnapshot(
  catalog: HarnessModelCatalog,
  overrides: Partial<GroupMemberConfigSnapshot> = {},
): GroupMemberConfigSnapshot {
  return {
    memberId: "11111111-1111-4111-8111-111111111111",
    threadId: "thread-1",
    harnessId: "antigravity",
    catalog,
    ...overrides,
  };
}

describe("group & role thinking option scoping", () => {
  const staticCatalog: HarnessModelCatalog = {
    models: [
      { ref: modelRef("orchestrator-neon"), label: "Orchestrator (Neon)" },
      {
        ref: modelRef("gemini-3.1-pro"),
        label: "Gemini 3.1 Pro",
        supportedThinkingOptionIds: [effortId("low"), effortId("high")],
      },
    ],
    defaultModel: modelRef("orchestrator-neon"),
    thinkingOptions: [
      { id: effortId("low"), label: "Low" },
      { id: effortId("high"), label: "High" },
    ],
    defaultThinkingOptionId: effortId("high"),
  };

  it("does not fall back to catalog.thinkingOptions for models without supportedThinkingOptionIds unless scope is activeModel", () => {
    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(staticCatalog, { effectiveModel: modelRef("orchestrator-neon") }),
      ),
    ).toEqual([]);

    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(staticCatalog, { effectiveModel: modelRef("gemini-3.1-pro") }),
      ),
    ).toEqual([
      { id: effortId("low"), label: "Low" },
      { id: effortId("high"), label: "High" },
    ]);

    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(
          { ...staticCatalog, thinkingOptionsScope: "activeModel" },
          { effectiveModel: modelRef("orchestrator-neon") },
        ),
      ),
    ).toEqual([
      { id: effortId("low"), label: "Low" },
      { id: effortId("high"), label: "High" },
    ]);

    // Explicit empty live availableThinkingOptions overrides activeModel catalog options.
    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(
          { ...staticCatalog, thinkingOptionsScope: "activeModel" },
          {
            effectiveModel: modelRef("orchestrator-neon"),
            availableThinkingOptions: [],
          },
        ),
      ),
    ).toEqual([]);
  });

  it("does not borrow another model's efforts when default or chosen model has no efforts", () => {
    const group: ModelProviderGroup = {
      id: "antigravity",
      name: "Antigravity",
      models: [
        { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
        {
          id: "gemini-3.1-pro",
          name: "Gemini 3.1 Pro",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "high",
          },
        },
      ],
    };

    expect(resolveThinkingEfforts(group, "")).toEqual([]);
    expect(resolveThinkingEfforts(group, "orchestrator-neon")).toEqual([]);
    expect(resolveThinkingEfforts(group, "gemini-3.1-pro")).toEqual([
      { id: "low", name: "Low" },
      { id: "high", name: "High" },
    ]);

    expect(resolveRoleThinkingEfforts(group.models, "")).toEqual([]);
    expect(resolveRoleThinkingEfforts(group.models, "orchestrator-neon")).toEqual([]);
    expect(resolveRoleThinkingEfforts(group.models, "gemini-3.1-pro")).toEqual([
      { id: "low", name: "Low" },
      { id: "high", name: "High" },
    ]);
  });

  it("resolves default Role model by defaultModelId/isDefault, preserves supported thinking when switching to default, and formats labels", () => {
    const models: ModelProviderGroup["models"] = [
      { id: "legacy-first", name: "Legacy First" },
      {
        id: "gpt-5.4",
        name: "GPT-5.4",
        fastModel: "gpt-5.4\u001fpriority",
        reasoning: {
          efforts: [
            { id: "low", name: "Low" },
            { id: "medium", name: "Medium" },
            { id: "high", name: "High" },
            { id: "xhigh", name: "Extra High" },
          ],
          defaultEffort: "medium",
        },
      },
      {
        id: "o3-mini",
        name: "o3-mini",
        reasoning: {
          efforts: [
            { id: "low", name: "Low" },
            { id: "medium", name: "Medium" },
          ],
          defaultEffort: "medium",
        },
      },
    ];

    // Default model uses defaultModelId instead of blindly taking models[0].
    expect(resolveRoleThinkingEfforts(models, "", "gpt-5.4").map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    // Fast variant key resolves efforts from its base model.
    expect(resolveRoleThinkingEfforts(models, "gpt-5.4\u001fpriority").map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    // Falls back to isDefault marker when defaultModelId is omitted.
    const withIsDefault = [
      models[0]!,
      { ...models[1]!, isDefault: true },
    ] as ModelProviderGroup["models"];
    expect(resolveRoleThinkingEfforts(withIsDefault, "").map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);

    // Switching back to Default ("") keeps thinkingOptionId when default model supports it.
    expect(nextThinkingOptionIdForModelChange(models, "", "high", "gpt-5.4")).toBe("high");
    // Clears only when default model explicitly declares efforts that exclude it.
    expect(nextThinkingOptionIdForModelChange(models, "", "xhigh", "o3-mini")).toBe("");
    // Preserves when default model has no reasoning.efforts metadata.
    expect(nextThinkingOptionIdForModelChange(models, "", "high", "legacy-first")).toBe("high");
    // Explicit model switch still clears unsupported effort.
    expect(nextThinkingOptionIdForModelChange(models, "o3-mini", "xhigh", "gpt-5.4")).toBe("");
    expect(nextThinkingOptionIdForModelChange(models, "gpt-5.4", "high", "gpt-5.4")).toBe("high");

    // Default model display label prioritizes defaultModelLabel / defaultModelId over models[0].
    expect(
      resolveDefaultRoleModelLabel({
        id: "codex",
        name: "Codex",
        defaultModelId: "gpt-5.4",
        defaultModelLabel: "GPT-5.4",
        models,
      }),
    ).toBe("GPT-5.4");
    expect(
      resolveDefaultRoleModelLabel({
        id: "codex",
        name: "Codex",
        defaultModelId: "gpt-5.4\u001fpriority",
        models,
      }),
    ).toBe("GPT-5.4 · Fast");

    // Localized effort labels unify Codex raw IDs and English names across zh & en.
    const tZh = (key: RolesLocaleKey) => rolesZh[key];
    const tEn = (key: RolesLocaleKey) => rolesEn[key];
    expect(formatRoleThinkingEffortLabel("xhigh", "xhigh", tZh)).toBe("超高");
    expect(formatRoleThinkingEffortLabel("high", "High", tZh)).toBe("高");
    expect(formatRoleThinkingEffortLabel("xhigh", "xhigh", tEn)).toBe("Extra High");
    expect(formatRoleThinkingEffortLabel("ultracode", "Ultracode", tZh)).toBe("Ultracode");
    expect(formatRoleThinkingEffortLabel("custom-tier", undefined, tZh)).toBe("custom-tier");
  });

  it("resolves GroupEditorModal default-model thinking efforts from defaultModelId instead of models[0]", () => {
    const doubaoGroup: ModelProviderGroup = {
      id: "doubao",
      name: "Doubao",
      defaultModelId: "deepseek-v4.1-flash",
      defaultModelLabel: "DeepSeek V4.1 Flash",
      models: [
        {
          id: "doubao-seed-code",
          name: "Doubao Seed Code",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "medium", name: "Medium" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "medium",
          },
        },
        {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "medium", name: "Medium" },
              { id: "high", name: "High" },
              { id: "xhigh", name: "Extra high" },
              { id: "max", name: "Max" },
            ],
            defaultEffort: "high",
          },
        },
      ],
    };

    expect(resolveThinkingEfforts(doubaoGroup, "").map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(resolveThinkingEfforts(doubaoGroup, "deepseek-v4.1-flash").map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(resolveThinkingEfforts(doubaoGroup, "doubao-seed-code").map((e) => e.id)).toEqual([
      "low",
      "medium",
      "high",
    ]);

    // When defaultModelId has no reasoning efforts while models[0] does, default returns [].
    const defaultNoEfforts: ModelProviderGroup = {
      id: "doubao",
      name: "Doubao",
      defaultModelId: "plain-model",
      models: [doubaoGroup.models[0]!, { id: "plain-model", name: "Plain Model" }],
    };
    expect(resolveThinkingEfforts(defaultNoEfforts, "")).toEqual([]);

    // Fast / ultrafast defaultModelId resolves both efforts and display label from its base model.
    const tieredGroup: ModelProviderGroup = {
      id: "codex",
      name: "Codex",
      defaultModelId: "gpt-5.4\u001fultrafast",
      models: [
        { id: "legacy-first", name: "Legacy First" },
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          ultrafastModel: "gpt-5.4\u001fultrafast",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "xhigh", name: "Extra High" },
            ],
          },
        },
      ],
    };
    expect(resolveThinkingEfforts(tieredGroup, "").map((e) => e.id)).toEqual(["low", "xhigh"]);
    expect(resolveThinkingEfforts(tieredGroup, "gpt-5.4\u001fultrafast").map((e) => e.id)).toEqual([
      "low",
      "xhigh",
    ]);
    expect(resolveHarnessDefaultModelLabel(tieredGroup)).toBe("GPT-5.4 · Ultrafast");
  });
});
