import { z } from "zod";

import type { ArticleVisual } from "@/lib/schemas/article";
import { isSafeImageUrl } from "@/lib/ui/sanitize";

const shortLabel = z.string().trim().min(1).max(80);
const mediumText = z.string().trim().min(1).max(200);

const architectureParamsSchema = z
  .object({
    title: shortLabel.optional(),
    layers: z
      .array(
        z
          .object({
            name: shortLabel,
            nodes: z.array(shortLabel).min(1).max(6),
          })
          .strict(),
      )
      .min(1)
      .max(6),
  })
  .strict();

const sequenceParamsSchema = z
  .object({
    actors: z.array(shortLabel).min(1).max(6),
    events: z
      .array(
        z
          .object({
            actor: shortLabel,
            label: mediumText,
          })
          .strict(),
      )
      .min(1)
      .max(10),
  })
  .strict()
  .superRefine((data, ctx) => {
    const actorSet = new Set(data.actors);
    data.events.forEach((ev, idx) => {
      if (!actorSet.has(ev.actor)) {
        ctx.addIssue({
          code: "custom",
          path: ["events", idx, "actor"],
          message: `Sequence event actor "${ev.actor}" is not declared in actors[]`,
        });
      }
    });
  });

const memoryLayoutParamsSchema = z
  .object({
    title: shortLabel.optional(),
    regions: z
      .array(
        z
          .object({
            label: shortLabel,
            range: z.string().trim().max(40).optional(),
            detail: mediumText.optional(),
            accent: z.string().trim().max(30).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

const cacheLineParamsSchema = z
  .object({
    caption: shortLabel.optional(),
    lineSizeBytes: z.union([z.number().int().positive().max(4096), z.string().trim().min(1).max(16)]).optional(),
    slots: z
      .array(
        z
          .object({
            offset: z.string().trim().min(1).max(24),
            label: shortLabel,
            state: z.string().trim().max(30).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

const timelineParamsSchema = z
  .object({
    title: shortLabel.optional(),
    events: z
      .array(
        z
          .object({
            year: z.string().trim().min(1).max(24),
            title: shortLabel,
            detail: mediumText.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

const stateMachineParamsSchema = z
  .object({
    initial: shortLabel,
    states: z
      .array(
        z
          .object({
            id: shortLabel,
            description: mediumText.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
    transitions: z
      .array(
        z
          .object({
            from: shortLabel,
            to: shortLabel,
            trigger: mediumText,
          })
          .strict(),
      )
      .max(12)
      .default([]),
  })
  .strict()
  .superRefine((data, ctx) => {
    const stateIds = new Set(data.states.map((s) => s.id));
    if (!stateIds.has(data.initial)) {
      ctx.addIssue({
        code: "custom",
        path: ["initial"],
        message: `Initial state "${data.initial}" is not declared in states[]`,
      });
    }
    data.transitions.forEach((tr, idx) => {
      if (!stateIds.has(tr.from)) {
        ctx.addIssue({
          code: "custom",
          path: ["transitions", idx, "from"],
          message: `Transition source "${tr.from}" is not declared in states[]`,
        });
      }
      if (!stateIds.has(tr.to)) {
        ctx.addIssue({
          code: "custom",
          path: ["transitions", idx, "to"],
          message: `Transition target "${tr.to}" is not declared in states[]`,
        });
      }
    });
  });

const chartParamsSchema = z
  .object({
    title: shortLabel.optional(),
    unit: z.string().trim().max(24).optional(),
    series: z
      .array(
        z
          .object({
            label: shortLabel,
            value: z.number().finite(),
            accent: z.string().trim().max(30).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

const comparisonParamsSchema = z
  .object({
    columns: z.array(shortLabel).min(2).max(5),
    rows: z.array(z.array(z.string().trim().min(1).max(120)).min(2).max(5)).min(1).max(8),
  })
  .strict()
  .superRefine((data, ctx) => {
    data.rows.forEach((row, idx) => {
      if (row.length !== data.columns.length) {
        ctx.addIssue({
          code: "custom",
          path: ["rows", idx],
          message: `Comparison row ${idx} has ${row.length} cells, expected ${data.columns.length}`,
        });
      }
    });
  });

const codeParamsSchema = z
  .object({
    language: z.string().trim().min(1).max(32),
    caption: shortLabel.optional(),
    lines: z.array(z.string().max(100, "Code line exceeds 100-character mobile render budget")).min(1).max(24),
    highlightLines: z.array(z.number().int().positive()).max(24).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.highlightLines) {
      for (const lineNum of data.highlightLines) {
        if (lineNum > data.lines.length) {
          ctx.addIssue({
            code: "custom",
            path: ["highlightLines"],
            message: `Highlighted line ${lineNum} exceeds total line count (${data.lines.length})`,
          });
        }
      }
    }
  });

const simulationParamsSchema = z
  .object({
    title: shortLabel.optional(),
    steps: z
      .array(
        z
          .object({
            label: shortLabel,
            status: z.string().trim().max(30).optional(),
            summary: mediumText,
            metrics: z
              .array(
                z
                  .object({
                    name: shortLabel,
                    value: z.string().trim().min(1).max(60),
                  })
                  .strict(),
              )
              .max(6)
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

const licensedImageParamsSchema = z
  .object({
    src: z
      .string()
      .trim()
      .min(1)
      .refine((v) => isSafeImageUrl(v), {
        message: "licensed_image src must be a safe https:// URL or relative / path",
      }),
    caption: mediumText.optional(),
    license: shortLabel,
  })
  .strict();

const VISUAL_SCHEMAS: Record<string, z.ZodTypeAny> = {
  architecture: architectureParamsSchema,
  sequence: sequenceParamsSchema,
  memory_layout: memoryLayoutParamsSchema,
  cache_line: cacheLineParamsSchema,
  timeline: timelineParamsSchema,
  state_machine: stateMachineParamsSchema,
  chart: chartParamsSchema,
  comparison: comparisonParamsSchema,
  code: codeParamsSchema,
  simulation: simulationParamsSchema,
  licensed_image: licensedImageParamsSchema,
};

export interface VisualValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateVisualBlock(visual: ArticleVisual, slideIndex: number): VisualValidationResult {
  const errors: string[] = [];

  if (!visual.alt || visual.alt.trim().length < 8) {
    errors.push(`slides[${slideIndex}].visual.alt: descriptive alt text (>=8 chars) is required`);
  }

  const schema = VISUAL_SCHEMAS[visual.template];
  if (!schema) {
    errors.push(`slides[${slideIndex}].visual.template: unsupported visual template "${visual.template}"`);
    return { valid: false, errors };
  }

  const parsed = schema.safeParse(visual.parameters);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const p = issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
      errors.push(`slides[${slideIndex}].visual.parameters${p}: ${issue.message}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
