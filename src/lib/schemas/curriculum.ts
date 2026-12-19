import { z } from "zod";

export const curriculumNodeSchema = z
  .object({
    id: z.string().min(1),
    domain: z.string().min(1),
    title: z.string().min(1),
    classification: z.enum(["fundamental", "applied"]),
    prerequisites: z.array(z.string().min(1)),
    learning_objectives: z.array(z.string().min(1)).min(1),
    content_depths: z.array(z.number().int().min(1).max(5)).min(1),
    interview_relevance: z.number().finite().min(0).max(1),
    status: z.string().min(1),
  })
  .strict();

export const curriculumListSchema = z.array(curriculumNodeSchema).min(1);

export type CurriculumNode = z.infer<typeof curriculumNodeSchema>;

export interface CurriculumGraphValidationResult {
  valid: boolean;
  count: number;
  errors: string[];
}

export function validateCurriculumGraph(nodes: readonly CurriculumNode[]): CurriculumGraphValidationResult {
  const errors: string[] = [];
  const nodeMap = new Map<string, CurriculumNode>();

  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      errors.push(`Duplicate concept ID: ${node.id}`);
    } else {
      nodeMap.set(node.id, node);
    }
  }

  for (const node of nodes) {
    for (const prereq of node.prerequisites) {
      if (prereq === node.id) {
        errors.push(`Self-prerequisite cycle on concept: ${node.id}`);
      } else if (!nodeMap.has(prereq)) {
        errors.push(`Concept "${node.id}" references missing prerequisite "${prereq}"`);
      }
    }
  }

  // 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = visited)
  const state = new Map<string, 0 | 1 | 2>();
  const visitingStack: string[] = [];

  const dfs = (id: string): void => {
    state.set(id, 1);
    visitingStack.push(id);

    const node = nodeMap.get(id);
    if (node) {
      for (const prereq of node.prerequisites) {
        if (!nodeMap.has(prereq)) continue;
        const prereqState = state.get(prereq) ?? 0;
        if (prereqState === 1) {
          const cycleStart = visitingStack.indexOf(prereq);
          const cyclePath = [...visitingStack.slice(cycleStart), prereq].join(" -> ");
          errors.push(`Prerequisite cycle detected: ${cyclePath}`);
        } else if (prereqState === 0) {
          dfs(prereq);
        }
      }
    }

    visitingStack.pop();
    state.set(id, 2);
  };

  for (const id of nodeMap.keys()) {
    if ((state.get(id) ?? 0) === 0) {
      dfs(id);
    }
  }

  return {
    valid: errors.length === 0,
    count: nodeMap.size,
    errors,
  };
}
