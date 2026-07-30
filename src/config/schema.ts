import path from 'node:path';

import { z } from 'zod';

import { STANDARD_AGENT_ROLES, normalizeAgentRole } from '../agents/roles.js';

const pathSchema = z.string().min(1);
// One pattern is the single source of truth for both the runtime validator and the
// published JSON Schema, so the control-character exclusion must live inside the
// pattern itself — expressing it as a separate code-point scan would make the
// published contract accept refs the runtime rejects.
const gitRefPattern =
  // eslint-disable-next-line no-control-regex -- deliberate: Git refs forbid control characters
  /^(?!@$)(?!\/)(?!.*\/$)(?!.*(?:^|\/)\.)(?!.*(?:^|\/)[^/]*\.(?:\/|$))(?!.*(?:^|\/)[^/]*\.lock(?:\/|$))(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*[ ~^:?*[\]\\\x00-\x1f\x7f]).+$/;

const gitRefSchema = z.string().min(1).max(255).regex(gitRefPattern, 'must be a valid Git ref');

export const STANDARD_SCALES = ['simple', 'normal', 'risky', 'large'] as const;

const standardRoleSchema = z.enum(STANDARD_AGENT_ROLES);

const roleSchema = z
  .string()
  .min(1)
  .transform((value, ctx) => {
    const normalized = normalizeAgentRole(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `role must be one of: ${STANDARD_AGENT_ROLES.join(', ')}`,
      });
      return z.NEVER;
    }
    return normalized;
  })
  .pipe(standardRoleSchema);

const agentSchema = z.object({
  label: z.string().min(1),
  role: roleSchema,
  runtime: z.enum(['codex', 'claude']),
  enabled: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

const templateSchema = z.object({
  format: z.enum(['markdown', 'text']).default('markdown'),
  version: z.number().int().positive(),
  placeholders: z.array(z.string().min(1)).min(1),
  body: z.string().min(1),
});

export const zigrixConfigSchema = z.object({
  paths: z
    .object({
      baseDir: pathSchema,
      tasksDir: pathSchema,
      evidenceDir: pathSchema,
      promptsDir: pathSchema,
      eventsFile: pathSchema,
      indexFile: pathSchema,
      runsDir: pathSchema,
      rulesDir: pathSchema,
    })
    .superRefine((value, ctx) => {
      const directoryEntries = [
        ['tasksDir', value.tasksDir],
        ['evidenceDir', value.evidenceDir],
        ['promptsDir', value.promptsDir],
        ['runsDir', value.runsDir],
        ['rulesDir', value.rulesDir],
      ] as const;
      const fileEntries = [
        ['eventsFile', value.eventsFile],
        ['indexFile', value.indexFile],
      ] as const;

      const seen = new Map<string, string>();
      for (const [name, rawPath] of [...directoryEntries, ...fileEntries]) {
        const normalized = path.resolve(rawPath);
        const existing = seen.get(normalized);
        if (existing) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${name} collides with ${existing}`,
            path: [name],
          });
          continue;
        }
        seen.set(normalized, name);
      }

      const directoryPaths = new Set(directoryEntries.map(([, rawPath]) => path.resolve(rawPath)));
      for (const [name, rawPath] of fileEntries) {
        const normalized = path.resolve(rawPath);
        if (directoryPaths.has(normalized)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${name} must not resolve to a runtime directory path`,
            path: [name],
          });
        }
      }
    }),
  workspace: z.object({
    projectsBaseDir: z.string().default(''),
  }),
  agents: z
    .object({
      registry: z.record(z.string(), agentSchema),
      orchestration: z.object({
        participants: z.array(z.string()),
        excluded: z.array(z.string()),
        orchestratorId: z.string().min(1),
      }),
    })
    .superRefine((value, ctx) => {
      const overlap = value.orchestration.participants.filter((item) =>
        value.orchestration.excluded.includes(item),
      );
      for (const agentId of overlap) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `agent '${agentId}' cannot be both participant and excluded`,
          path: ['orchestration', 'excluded'],
        });
      }

      const knownAgents = new Set(Object.keys(value.registry));
      for (const agentId of value.orchestration.participants) {
        if (!knownAgents.has(agentId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `participant '${agentId}' must exist in registry`,
            path: ['orchestration', 'participants'],
          });
        }
      }
      for (const agentId of value.orchestration.excluded) {
        if (!knownAgents.has(agentId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `excluded agent '${agentId}' must exist in registry`,
            path: ['orchestration', 'excluded'],
          });
        }
      }

      // Only validate orchestratorId against registry when agents are registered
      // During bootstrap (addAgent one-by-one), registry may not yet include the orchestrator
      const orchestratorId = value.orchestration.orchestratorId;
      const hasOrchestratorInRegistry = knownAgents.has(orchestratorId);
      const hasAnyOrchestrator = Object.values(value.registry).some(
        (agent) => agent.role === 'orchestrator',
      );

      if (hasAnyOrchestrator && !hasOrchestratorInRegistry) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `orchestratorId '${orchestratorId}' must exist in registry`,
          path: ['orchestration', 'orchestratorId'],
        });
      }

      if (hasOrchestratorInRegistry && value.registry[orchestratorId]?.enabled === false) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `orchestratorId '${orchestratorId}' must reference an enabled agent`,
          path: ['orchestration', 'orchestratorId'],
        });
      }

      if (
        value.orchestration.participants.length > 0 &&
        hasOrchestratorInRegistry &&
        !value.orchestration.participants.includes(orchestratorId)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `orchestratorId '${orchestratorId}' must be included in participants when participant mode is active`,
          path: ['orchestration', 'participants'],
        });
      }

      if (value.orchestration.excluded.includes(orchestratorId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `orchestratorId '${orchestratorId}' cannot be excluded`,
          path: ['orchestration', 'orchestratorId'],
        });
      }
    }),
  repositories: z.record(
    z.string().regex(/^[a-f0-9]{64}$/, 'repository identity must be a SHA-256 hex digest'),
    z.object({
      defaultBaseRef: gitRefSchema.optional(),
    }).strict(),
  ),
  rules: z.object({
    scales: z
      .record(
        z.string(),
        z.object({
          requiredRoles: z.array(roleSchema),
          optionalRoles: z.array(roleSchema),
        }),
      )
      .superRefine((value, ctx) => {
        for (const scale of STANDARD_SCALES) {
          if (!(scale in value)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `rules.scales must define '${scale}'`,
              path: [scale],
            });
          }
        }

        for (const [scale, policy] of Object.entries(value)) {
          const overlap = policy.requiredRoles.filter((role) =>
            policy.optionalRoles.includes(role),
          );
          for (const role of overlap) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `scale '${scale}' cannot list role '${role}' as both required and optional`,
              path: [scale],
            });
          }
        }
      }),
    completion: z.object({
      requireQa: z.boolean(),
      requireEvidence: z.boolean(),
      requireUserReport: z.boolean(),
    }),
    stale: z.object({
      defaultHours: z.number().positive(),
    }),
  }),
  templates: z.object({
    workerPrompt: templateSchema,
    finalReport: templateSchema,
  }),
  runtime: z.object({
    outputMode: z.enum(['text', 'json']),
    jsonIndent: z.number().int().min(0).max(8),
  }),
}).strict();

export type ZigrixConfig = z.infer<typeof zigrixConfigSchema>;

export const zigrixConfigJsonSchema = {
  ...z.toJSONSchema(zigrixConfigSchema),
  title: 'ZigrixConfig',
} as const;
