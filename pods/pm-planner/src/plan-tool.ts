import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';

/**
 * The tool: what shape a plan has. The plan comes back as a function call, not
 * as prose: `deliver_plan` is declared as a tool and the model is required to
 * call it, so the shape is the model provider's problem rather than ours.
 */

const strings = (): { type: 'array'; items: { type: 'string' } } => ({ type: 'array', items: { type: 'string' } });

export const PLAN_TOOL: ChatCompletionFunctionTool = {
  type: 'function',
  function: {
    name: 'deliver_plan',
    description: 'Deliver the project plan.',
    parameters: {
      type: 'object',
      required: ['objective', 'scope', 'milestones', 'tasks', 'risks', 'openQuestions', 'doneCriteria'],
      properties: {
        objective: {
          type: 'string',
          description: 'What this project is for, in one or two sentences.',
        },
        scope: {
          type: 'object',
          required: ['included', 'excluded'],
          properties: {
            included: strings(),
            excluded: {
              ...strings(),
              description:
                'What a reader would reasonably assume is included ' +
                'and is NOT. Empty means you did not think about ' +
                'the boundary.',
            },
          },
        },
        milestones: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name', 'outcome'],
            properties: {
              name: { type: 'string' },
              outcome: {
                type: 'string',
                description: 'Something a person could look at and confirm happened.',
              },
            },
          },
        },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'title', 'milestone'],
            properties: {
              id: { type: 'string', description: 'Short, e.g. t1.' },
              title: { type: 'string' },
              milestone: { type: 'string', description: 'Name of its milestone.' },
              dependsOn: {
                ...strings(),
                description: 'Task ids this one waits for. Empty means it can start now.',
              },
            },
          },
        },
        risks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['statement', 'mitigation'],
            properties: {
              statement: { type: 'string' },
              mitigation: { type: 'string' },
            },
          },
        },
        openQuestions: {
          ...strings(),
          description:
            'Decisions you could not make from what you were told. ' + 'Empty is a strong claim and almost never true.',
        },
        doneCriteria: {
          ...strings(),
          description: 'How anyone can tell the work is finished.',
        },
        entities: {
          type: 'array',
          description: 'Only for software projects. Omit otherwise.',
          items: {
            type: 'object',
            required: ['name', 'description'],
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
        flows: {
          type: 'array',
          description: 'Only for software projects. Omit otherwise.',
          items: {
            type: 'object',
            required: ['name', 'steps'],
            properties: { name: { type: 'string' }, steps: strings() },
          },
        },
        constraints: {
          type: 'array',
          description: 'Only for software projects. Omit otherwise.',
          items: {
            type: 'object',
            required: ['kind', 'statement'],
            properties: {
              kind: {
                type: 'string',
                enum: ['performance', 'security', 'compatibility', 'other'],
              },
              statement: { type: 'string' },
            },
          },
        },
      },
    },
  },
};
