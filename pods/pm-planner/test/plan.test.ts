import { describe, expect, it } from 'vitest';
import { loadConfig, pyFloat, pyInt } from '@/config';
import { extract } from '@/model';
import { PlanError, objects, renderContext, texts, validate } from '@/plan';

const LIMITS = { maxContextChars: 200000, maxFileChars: 60000 };

describe('validate', () => {
  it('names every missing actionable part', () => {
    expect(() => validate({ objective: 'x' })).toThrow(
      'the plan is missing milestones, tasks, doneCriteria — a plan without those is not actionable',
    );
    expect(() =>
      validate({ objective: 'x', milestones: [{ name: 'm', outcome: 'o' }], doneCriteria: ['d'] }),
    ).toThrow('the plan is missing tasks — a plan without those is not actionable');
  });

  it('rejects answers without an object or an objective', () => {
    expect(() => validate([1])).toThrow(new PlanError("the model's answer was not an object"));
    expect(() => validate({ objective: '  ' })).toThrow('the plan has no objective');
    expect(() => validate({ objective: 5 })).toThrow('the plan has no objective');
  });

  it('collapses unknown constraint kinds to other and keeps the statement', () => {
    const plan = validate({
      objective: 'x',
      milestones: [{ name: 'm', outcome: 'o' }],
      tasks: [{ id: 't', title: 'T' }],
      doneCriteria: ['d'],
      openQuestions: ['q'],
      constraints: [{ kind: 'speed', statement: ' fast ' }, { kind: 'performance', statement: 'p' }, { kind: 'x' }],
    });
    expect(plan.constraints).toEqual([
      { kind: 'other', statement: ' fast ' },
      { kind: 'performance', statement: 'p' },
    ]);
    expect(plan.openQuestions).toEqual(['q']);
    expect('entities' in plan).toBe(false);
    expect('flows' in plan).toBe(false);
  });

  it('drops flows when none has steps', () => {
    const plan = validate({
      objective: 'x',
      milestones: [{ name: 'm', outcome: 'o' }],
      tasks: [{ id: 't', title: 'T' }],
      doneCriteria: ['d'],
      flows: [{ name: 'a', steps: [] }, { name: 'b' }],
      constraints: [],
    });
    expect('flows' in plan).toBe(false);
    expect('constraints' in plan).toBe(false);
  });

  it('texts and objects never raise', () => {
    expect(texts('abc')).toEqual([]);
    expect(texts([' a ', '', ' ', 1, null])).toEqual(['a']);
    expect(objects({ a: 1 }, ['a'])).toEqual([]);
    expect(objects([{ a: 'x' }, { a: ' ' }, 'a', { b: 'y' }], ['a'])).toEqual([{ a: 'x' }]);
  });
});

describe('extract', () => {
  it('quotes the prose when the model did not call the tool', () => {
    const message = { role: 'assistant' as const, content: `  ${'p'.repeat(250)}  `, refusal: null };
    expect(() => extract(message, 8000)).toThrow(`the model answered without calling deliver_plan: ${'p'.repeat(200)}`);
  });
});

describe('renderContext', () => {
  it('ignores falsy values and iterates strings and dicts like Python', () => {
    expect(renderContext(null, LIMITS)).toEqual(['', []]);
    expect(renderContext([], LIMITS)).toEqual(['', []]);
    expect(renderContext('ab', LIMITS)).toEqual([
      '',
      [
        { name: 'a', reason: 'not a file object' },
        { name: 'b', reason: 'not a file object' },
      ],
    ]);
    expect(renderContext([['x'.repeat(100)]], LIMITS)[1][0]?.name).toBe(`['${'x'.repeat(78)}`);
  });
});

describe('loadConfig', () => {
  it('reads the defaults and fails on invalid numbers like Python int()/float()', () => {
    expect(loadConfig({})).toEqual({
      apiKey: '',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'google/gemini-2.0-flash-001',
      maxTokens: 8000,
      temperature: 0.3,
      maxContextChars: 200000,
      maxFileChars: 60000,
    });
    expect(loadConfig({ PM_MAX_TOKENS: ' 4_000 ', PM_TEMPERATURE: '.5' })).toMatchObject({ maxTokens: 4000, temperature: 0.5 });
    expect(() => loadConfig({ PM_MAX_TOKENS: 'abc' })).toThrow("invalid literal for int() with base 10: 'abc'");
    expect(() => loadConfig({ PM_TEMPERATURE: 'warm' })).toThrow("could not convert string to float: 'warm'");
  });

  it('parses ints and floats with Python rules', () => {
    expect(pyInt('-12')).toBe(-12);
    expect(() => pyInt('1.5')).toThrow("invalid literal for int() with base 10: '1.5'");
    expect(pyFloat('1e-2')).toBe(0.01);
    expect(pyFloat('-inf')).toBe(-Infinity);
    expect(Number.isNaN(pyFloat('NaN'))).toBe(true);
    expect(() => pyFloat('1__0')).toThrow("could not convert string to float: '1__0'");
  });
});
