import { describe, expect, it } from 'vitest';
import { HOUR, SECOND } from '@/common/duration';
import type { DockerClient } from '@/runtime/docker-client';
import {
  formatBytes,
  generateRecommendations,
  Priority,
  type Recommendation,
  RecommendationType,
  StatsDisplay,
  StatsHistory,
  StatsReport,
  StatsSample,
  Tracker,
  TrackerOptions,
} from '@/stats/tracker';

describe('stats tracker', () => {
  it('TrackerNew', () => {
    expect(new Tracker(null)).toBeDefined();
  });

  it('StatsSampleNew', () => {
    const sample = new StatsSample({
      timestamp: new Date(),
      cpuPercent: 25.5,
      memoryBytes: 1024 * 1024 * 100,
      memoryLimit: 1024 * 1024 * 512,
    });
    expect(sample.cpuPercent).toBe(25.5);
    expect(sample.memoryBytes).toBe(1024 * 1024 * 100);
  });

  it('StatsSampleMemoryPercent', () => {
    expect(new StatsSample({ memoryBytes: 100, memoryLimit: 400 }).memoryPercent()).toBe(25);
  });

  it('StatsSampleMemoryPercentNoLimit', () => {
    expect(new StatsSample({ memoryBytes: 100, memoryLimit: 0 }).memoryPercent()).toBe(0);
  });

  it('StatsHistoryNew', () => {
    expect(new StatsHistory(100).maxSamples).toBe(100);
  });

  it('StatsHistoryAdd', () => {
    const history = new StatsHistory(10);
    history.add(new StatsSample({ cpuPercent: 25 }));
    expect(history.samples).toHaveLength(1);
  });

  it('StatsHistoryMaxSamples', () => {
    const history = new StatsHistory(3);
    for (const cpu of [10, 20, 30, 40]) {
      history.add(new StatsSample({ cpuPercent: cpu }));
    }
    expect(history.samples).toHaveLength(3);
    expect(history.samples[0]?.cpuPercent).toBe(20);
    expect(history.samples[2]?.cpuPercent).toBe(40);
  });

  it('StatsHistoryAverage', () => {
    const history = new StatsHistory(10);
    history.add(new StatsSample({ cpuPercent: 10, memoryBytes: 100 }));
    history.add(new StatsSample({ cpuPercent: 20, memoryBytes: 200 }));
    history.add(new StatsSample({ cpuPercent: 30, memoryBytes: 300 }));
    const avg = history.average();
    expect(avg.cpuPercent).toBe(20);
    expect(avg.memoryBytes).toBe(200);
  });

  it('StatsHistoryAverageEmpty', () => {
    expect(new StatsHistory(10).average().cpuPercent).toBe(0);
  });

  it('StatsHistoryMax', () => {
    const history = new StatsHistory(10);
    history.add(new StatsSample({ cpuPercent: 10, memoryBytes: 100 }));
    history.add(new StatsSample({ cpuPercent: 50, memoryBytes: 500 }));
    history.add(new StatsSample({ cpuPercent: 30, memoryBytes: 300 }));
    const max = history.max();
    expect(max.cpuPercent).toBe(50);
    expect(max.memoryBytes).toBe(500);
  });

  it('StatsHistoryMin', () => {
    const history = new StatsHistory(10);
    history.add(new StatsSample({ cpuPercent: 10, memoryBytes: 100 }));
    history.add(new StatsSample({ cpuPercent: 50, memoryBytes: 500 }));
    history.add(new StatsSample({ cpuPercent: 30, memoryBytes: 300 }));
    const min = history.min();
    expect(min.cpuPercent).toBe(10);
    expect(min.memoryBytes).toBe(100);
  });

  it('StatsReportNew', () => {
    expect(new StatsReport()).toBeDefined();
  });

  it('StatsReportSummary', () => {
    const report = new StatsReport({
      containerId: 'abc123',
      duration: 1 * HOUR,
      sampleCount: 60,
      avgCpuPercent: 25.5,
      maxCpuPercent: 80,
      avgMemory: 1024 * 1024 * 100,
      maxMemory: 1024 * 1024 * 200,
    });
    const summary = report.summary();
    expect(summary).toContain('CPU');
    expect(summary).toContain('Memory');
    expect(summary).toBe(
      'Container: abc123\nDuration: 1h0m0s\nSamples: 60\nCPU: avg=25.5%, max=80.0%\nMemory: avg=100.0 MB, max=200.0 MB\n',
    );
  });

  it('TrackerOptionsNew', () => {
    expect(new TrackerOptions()).toBeDefined();
  });

  it('TrackerOptionsDefaults', () => {
    const opts = new TrackerOptions();
    expect(opts.interval).toBe(1 * SECOND);
    expect(opts.maxSamples).toBe(3600);
  });

  it('TrackerOptionsWithInterval', () => {
    expect(new TrackerOptions().withInterval(5 * SECOND).interval).toBe(5 * SECOND);
  });

  it('TrackerOptionsWithMaxSamples', () => {
    expect(new TrackerOptions().withMaxSamples(100).maxSamples).toBe(100);
  });

  it('RecommendationNew', () => {
    const rec: Recommendation = {
      type: RecommendationType.Memory,
      description: 'Consider increasing memory limit',
      priority: Priority.High,
    };
    expect(rec.type).toBe(RecommendationType.Memory);
    expect(rec.priority).toBe(Priority.High);
  });

  it('RecommendationTypeValues', () => {
    expect(RecommendationType.Memory).toBe('memory');
    expect(RecommendationType.CPU).toBe('cpu');
    expect(RecommendationType.General).toBe('general');
  });

  it('PriorityValues', () => {
    expect(Priority.Low).toBe('low');
    expect(Priority.Medium).toBe('medium');
    expect(Priority.High).toBe('high');
  });

  it('GenerateRecommendationsHighMemory', () => {
    const recs = generateRecommendations(
      new StatsReport({ avgCpuPercent: 50, maxCpuPercent: 70, avgMemoryPercent: 95, maxMemoryPercent: 99 }),
    );
    expect(recs.length).toBeGreaterThan(0);
    expect(recs.some((r) => r.type === RecommendationType.Memory)).toBe(true);
  });

  it('GenerateRecommendationsHighCPU', () => {
    const recs = generateRecommendations(
      new StatsReport({ avgCpuPercent: 95, maxCpuPercent: 100, avgMemoryPercent: 50 }),
    );
    expect(recs.length).toBeGreaterThan(0);
    expect(recs.some((r) => r.type === RecommendationType.CPU)).toBe(true);
  });

  it('GenerateRecommendationsHealthy', () => {
    const recs = generateRecommendations(
      new StatsReport({ avgCpuPercent: 25, maxCpuPercent: 50, avgMemoryPercent: 30, maxMemoryPercent: 40 }),
    );
    expect(recs).toHaveLength(0);
  });

  it('StatsDisplayNew', () => {
    expect(new StatsDisplay()).toBeDefined();
  });

  it('StatsDisplayFormatSample', () => {
    const output = new StatsDisplay().formatSample(
      new StatsSample({ cpuPercent: 25.5, memoryBytes: 1024 * 1024 * 100, memoryLimit: 1024 * 1024 * 512 }),
    );
    expect(output).toContain('CPU');
    expect(output).toContain('Memory');
    expect(output).toBe('CPU: 25.5%, Memory: 100.0 MB (19.5%)');
  });

  it('StatsDisplayFormatReport', () => {
    const output = new StatsDisplay().formatReport(
      new StatsReport({ containerId: 'abc123', duration: 1 * HOUR, avgCpuPercent: 25.5, maxCpuPercent: 80 }),
    );
    expect(output).toContain('abc123');
    expect(output).toContain('CPU');
  });

  it.each([
    [0, '0 B'],
    [512, '512 B'],
    [1024, '1.0 KB'],
    [1024 * 1024, '1.0 MB'],
    [1024 * 1024 * 1024, '1.0 GB'],
  ])('FormatBytes %i', (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });

  it('Start and GenerateReport', async () => {
    await expect(new Tracker(null).start('abc')).rejects.toThrow('no Docker client available');

    const tracker = new Tracker({} as DockerClient);
    expect(tracker.generateReport('abc').sampleCount).toBe(0);
    await tracker.start('abc', new TrackerOptions().withMaxSamples(2));
    tracker.getHistory('abc')?.add(new StatsSample({ cpuPercent: 10, memoryBytes: 100 }));
    tracker.getHistory('abc')?.add(new StatsSample({ cpuPercent: 30, memoryBytes: 300 }));
    const report = tracker.generateReport('abc');
    expect(report.containerId).toBe('abc');
    expect(report.sampleCount).toBe(2);
    expect(report.avgCpuPercent).toBe(20);
    expect(report.maxMemory).toBe(300);
    expect(report.minMemory).toBe(100);
  });
});
