import { describe, expect, it } from "vitest";
import {
  buildModelDialogOption,
  buildModelDialogOptions,
} from "./modelDialogOptions";
import type { SessionModel } from "../../../shared/apiTypes";

const sample = (patch: Partial<SessionModel> = {}): SessionModel => ({
  provider: "omniroute",
  id: "auto/best-coding",
  name: "OmniRoute Coding Best",
  ...patch,
});

describe("buildModelDialogOption", () => {
  it("uses model.name as the visible label when present", () => {
    const option = buildModelDialogOption(sample(), undefined, undefined);
    expect(option.value).toBe("omniroute/auto/best-coding");
    expect(option.label).toBe("OmniRoute Coding Best");
    expect(option.description).toBe("omniroute");
    expect(option.label.includes("auto/best-coding")).toBe(false);
  });

  it("falls back to model.id when model.name is missing", () => {
    const modelWithoutName: SessionModel = { provider: "omniroute", id: "auto/best-coding" };
    const option = buildModelDialogOption(modelWithoutName, undefined, undefined);
    expect(option.label).toBe("auto/best-coding");
    expect(option.value).toBe("omniroute/auto/best-coding");
  });

  it("falls back to model.id when model.name is empty or whitespace", () => {
    const emptyName = buildModelDialogOption(sample({ name: "" }), undefined, undefined);
    expect(emptyName.label).toBe("auto/best-coding");
    const blankName = buildModelDialogOption(sample({ name: "   " }), undefined, undefined);
    expect(blankName.label).toBe("auto/best-coding");
  });

  it("trims surrounding whitespace from model.name", () => {
    const option = buildModelDialogOption(
      sample({ name: "  OmniRoute Coding Best  " }),
      undefined,
      undefined,
    );
    expect(option.label).toBe("OmniRoute Coding Best");
  });

  it("preserves the exact value (provider/id) verbatim", () => {
    const cases = [
      sample({ provider: "openai", id: "gpt-4o", name: "GPT-4o" }),
      sample({ provider: "anthropic", id: "claude-3-5-sonnet", name: "Claude 3.5 Sonnet" }),
      sample({ provider: "omniroute", id: "auto/coding:fast", name: "OmniRoute Coding Fast" }),
      sample({ provider: "omniroute", id: "auto/coding:reliable", name: "OmniRoute Coding Reliable" }),
    ];
    for (const m of cases) {
      const option = buildModelDialogOption(m, undefined, undefined);
      const provider = m.provider ?? "";
      const id = m.id ?? "";
      expect(option.value).toBe(`${provider}/${id}`);
    }
  });

  it("annotates the current row with ' ✓ current' without affecting the value", () => {
    const option = buildModelDialogOption(sample(), "omniroute", "auto/best-coding");
    expect(option.label).toBe("OmniRoute Coding Best ✓ current");
    expect(option.value).toBe("omniroute/auto/best-coding");
  });

  it("does not annotate non-current rows", () => {
    const option = buildModelDialogOption(
      sample({ id: "auto/coding:fast", name: "OmniRoute Coding Fast" }),
      "omniroute",
      "auto/best-coding",
    );
    expect(option.label).toBe("OmniRoute Coding Fast");
    expect(option.label.includes("current")).toBe(false);
  });

  it("handles missing provider/id gracefully", () => {
    const option = buildModelDialogOption(
      { name: "Bare" } satisfies SessionModel,
      undefined,
      undefined,
    );
    expect(option.value).toBe("/");
    expect(option.label).toBe("Bare");
    expect(option.description).toBe("");
  });

  it("does NOT invent or rewrite model.id when name is present", () => {
    // Display name vs wire contract are deliberately decoupled.
    const option = buildModelDialogOption(
      {
        provider: "omniroute",
        id: "auto/coding:reliable",
        name: "Reliable Coding Combo",
      },
      undefined,
      undefined,
    );
    expect(option.label).toBe("Reliable Coding Combo");
    expect(option.value).toBe("omniroute/auto/coding:reliable");
  });
});

describe("buildModelDialogOptions", () => {
  const catalog: SessionModel[] = [
    {
      provider: "omniroute",
      id: "auto/best-coding",
      name: "OmniRoute Coding Best",
    },
    {
      provider: "omniroute",
      id: "auto/coding:fast",
      name: "OmniRoute Coding Fast",
    },
    {
      provider: "omniroute",
      id: "auto/coding:reliable",
      name: "OmniRoute Coding Reliable",
    },
    {
      provider: "openai",
      id: "gpt-4o",
      name: "GPT-4o",
    },
    {
      provider: "openai",
      id: "gpt-4o-mini",
      name: "GPT-4o mini",
    },
  ];

  it("returns the catalog with friendly labels and exact values", () => {
    const dialog = buildModelDialogOptions(catalog, undefined);
    expect(dialog.title).toBe("Select Model");
    expect(dialog.options.length).toBe(catalog.length);
    for (const option of dialog.options) {
      // The value must always equal "<provider>/<id>" — no rewriting.
      expect(option.value).toMatch(/^[^/]+\/.+$/);
    }
    // The three OmniRoute rows must use the registered display name.
    const omniLabels = dialog.options
      .filter((o) => o.value.startsWith("omniroute/"))
      .map((o) => o.label);
    expect(omniLabels).toEqual([
      "OmniRoute Coding Best",
      "OmniRoute Coding Fast",
      "OmniRoute Coding Reliable",
    ]);
  });

  it("includes the current row's selectedValue when current is provided", () => {
    const dialog = buildModelDialogOptions(catalog, {
      provider: "omniroute",
      id: "auto/coding:reliable",
    });
    expect(dialog.selectedValue).toBe("omniroute/auto/coding:reliable");
    const reliable = dialog.options.find((o) => o.value === "omniroute/auto/coding:reliable");
    expect(reliable?.label).toBe("OmniRoute Coding Reliable ✓ current");
  });

  it("still emits selectedValue when the current pair is unknown to the catalog", () => {
    // The picker needs `selectedValue` to scroll the row into
    // focus; the helper does not filter against the catalog
    // itself because the live status may legitimately lag the
    // live catalog (e.g. just-removed model). Value is what
    // setModel() will see when the picker closes.
    const dialog = buildModelDialogOptions(catalog, {
      provider: "openai",
      id: "gpt-3.5-turbo",
    });
    expect(dialog.selectedValue).toBe("openai/gpt-3.5-turbo");
  });

  it("omits selectedValue when current has no provider or id", () => {
    const dialog = buildModelDialogOptions(catalog, {});
    expect(dialog.selectedValue).toBeUndefined();
  });

  it("ignores extra whitespace inside model.name", () => {
    const dialog = buildModelDialogOptions(
      [{ provider: "omniroute", id: "auto/best-coding", name: "  Coding Best  " }],
      undefined,
    );
    expect(dialog.options[0]?.label).toBe("Coding Best");
  });

  it("falls back to model.id for unnamed models in mixed catalogs", () => {
    const dialog = buildModelDialogOptions(
      [
        { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
        { provider: "openai", id: "gpt-4o-mini" }, // no name
      ],
      undefined,
    );
    expect(dialog.options.map((o) => o.label)).toEqual(["GPT-4o", "gpt-4o-mini"]);
  });

  it("returns an empty dialog when the catalog is empty", () => {
    const dialog = buildModelDialogOptions([], undefined);
    expect(dialog.title).toBe("Select Model");
    expect(dialog.options).toEqual([]);
    expect(dialog.selectedValue).toBeUndefined();
  });

  it("returns an empty dialog when the catalog is undefined or non-array", () => {
    expect(buildModelDialogOptions(undefined, undefined)).toEqual({
      title: "Select Model",
      options: [],
    });
    expect(buildModelDialogOptions(null, undefined)).toEqual({
      title: "Select Model",
      options: [],
    });
  });
});
