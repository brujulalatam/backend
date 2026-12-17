import { describe, expect, it } from 'vitest';
import { MINUTE } from '@/common/duration';
import {
  calculateCpuPercent,
  DefaultHealthThresholds,
  HealthChecker,
  HealthReport,
  HealthStatus,
  type HealthCheckOptions,
  type HealthClient,
  type HealthThresholds,
} from '@/container/health';

describe('HealthChecker', () => {
  it('TestHealthCheckerNew', () => {
    expect(new HealthChecker(null)).toBeDefined();
  });

  it('TestHealthStatusValues', () => {
    expect(HealthStatus.Healthy).toBe('healthy');
    expect(HealthStatus.Unhealthy).toBe('unhealthy');
    expect(HealthStatus.Starting).toBe('starting');
    expect(HealthStatus.Unknown).toBe('unknown');
  });

  it('checks a container through the Docker API', async () => {
    const startedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const client = {
      containerInspect: () => Promise.resolve({ State: { StartedAt: startedAt } }),
      containerStats: () =>
        Promise.resolve({
          memory_stats: { usage: 100, limit: 1000 },
          cpu_stats: { cpu_usage: { total_usage: 200, percpu_usage: [1, 1] }, system_cpu_usage: 2000 },
          precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
          networks: { eth0: { rx_bytes: 10, tx_bytes: 20 } },
        }),
      containerTop: () =>
        Promise.resolve({
          Titles: ['PID', 'PPID', 'S', 'USER', 'CMD'],
          Processes: [
            ['1', '0', 'S', 'root', 'sleep infinity'],
            ['20', '1', 'Z', 'root', 'defunct'],
          ],
        }),
      execCreate: () => Promise.reject(new Error('unused')),
      execAttach: () => Promise.reject(new Error('unused')),
      execInspect: () => Promise.reject(new Error('unused')),
    } as unknown as HealthClient;

    const report = await new HealthChecker(client).check('abc', {
      thresholds: { ...DefaultHealthThresholds },
      checkProcesses: true,
      checkNetwork: true,
    });

    expect(report.memoryUsage).toBe(100);
    expect(report.memoryLimit).toBe(1000);
    expect(report.cpuPercent).toBeCloseTo(20);
    expect(report.networkRxBytes).toBe(10);
    expect(report.networkTxBytes).toBe(20);
    expect(report.processCount).toBe(2);
    expect(report.orphanCount).toBe(1);
    expect(report.orphanPids).toEqual([20]);
    expect(report.uptime()).toBeGreaterThanOrEqual(5 * MINUTE);
    expect(report.status).toBe(HealthStatus.Unhealthy);
  });
});

describe('HealthReport', () => {
  it('TestHealthReportStruct', () => {
    const report = new HealthReport({ containerId: 'container123', status: HealthStatus.Unknown });
    expect(report.containerId).toBe('container123');
    expect(report.status).toBe(HealthStatus.Unknown);
  });

  it('TestHealthReportIsHealthy', () => {
    expect(new HealthReport({ status: HealthStatus.Healthy }).status === HealthStatus.Healthy).toBe(true);
    expect(new HealthReport({ status: HealthStatus.Unhealthy }).status === HealthStatus.Healthy).toBe(false);
    expect(new HealthReport({ status: HealthStatus.Starting }).status === HealthStatus.Healthy).toBe(false);
    expect(new HealthReport({ status: HealthStatus.Unknown }).status === HealthStatus.Healthy).toBe(false);
  });

  it('TestHealthReportProcessCount', () => {
    expect(new HealthReport({ processCount: 5 }).processCount).toBe(5);
  });

  it('TestHealthReportOrphans', () => {
    const report = new HealthReport({ orphanCount: 2, orphanPids: [123, 456] });
    expect(report.orphanCount).toBe(2);
    expect(report.orphanPids).toContain(123);
    expect(report.orphanPids).toContain(456);
  });

  it('TestHealthReportZombies', () => {
    const report = new HealthReport({ zombieCount: 1, zombiePids: [789] });
    expect(report.zombieCount).toBe(1);
    expect(report.zombiePids).toContain(789);
  });

  it('TestHealthReportMemoryUsage', () => {
    const report = new HealthReport({ memoryUsage: 1024 * 1024 * 100, memoryLimit: 1024 * 1024 * 512 });
    expect(report.memoryUsage).toBe(1024 * 1024 * 100);
    expect(report.memoryLimit).toBe(1024 * 1024 * 512);
  });

  it('TestHealthReportMemoryPercent', () => {
    expect(new HealthReport({ memoryUsage: 100, memoryLimit: 400 }).memoryPercent()).toBe(25.0);
  });

  it('TestHealthReportMemoryPercentNoLimit', () => {
    expect(new HealthReport({ memoryUsage: 100, memoryLimit: 0 }).memoryPercent()).toBe(0.0);
  });

  it('TestHealthReportCPUUsage', () => {
    expect(new HealthReport({ cpuPercent: 45.5 }).cpuPercent).toBe(45.5);
  });

  it('TestHealthReportUptime', () => {
    const report = new HealthReport({ startedAt: new Date(Date.now() - 10 * 60 * 1000) });
    const uptime = report.uptime();
    expect(uptime).toBeGreaterThanOrEqual(10 * MINUTE);
    expect(uptime).toBeLessThan(11 * MINUTE);
  });

  it('TestHealthReportUptimeNotStarted', () => {
    expect(new HealthReport().uptime()).toBe(0);
  });

  it('TestHealthReportNetwork', () => {
    const report = new HealthReport({ networkRxBytes: 1024 * 1024, networkTxBytes: 512 * 1024 });
    expect(report.networkRxBytes).toBe(1024 * 1024);
    expect(report.networkTxBytes).toBe(512 * 1024);
  });

  it('TestHealthReportProblems', () => {
    const report = new HealthReport({ problems: ['High memory usage', 'Orphan processes detected'] });
    expect(report.problems).toHaveLength(2);
    expect(report.problems).toContain('High memory usage');
  });

  it('TestHealthReportAddProblem', () => {
    const report = new HealthReport({ containerId: 'container123' });
    report.addProblem('Test problem');
    expect(report.problems).toEqual(['Test problem']);
  });

  it('TestHealthReportHasProblems', () => {
    expect(new HealthReport().problems.length > 0).toBe(false);
    expect(new HealthReport({ problems: ['issue'] }).problems.length > 0).toBe(true);
  });

  it('TestHealthReportEvaluateHealthy', () => {
    const report = new HealthReport({
      memoryUsage: 100,
      memoryLimit: 1000,
      cpuPercent: 50.0,
      orphanCount: 0,
      zombieCount: 0,
      processCount: 5,
    });
    report.evaluate(DefaultHealthThresholds);
    expect(report.status).toBe(HealthStatus.Healthy);
    expect(report.problems).toHaveLength(0);
  });

  it('TestHealthReportEvaluateHighMemory', () => {
    const report = new HealthReport({ memoryUsage: 950, memoryLimit: 1000, cpuPercent: 50.0 });
    report.evaluate(DefaultHealthThresholds);
    expect(report.status).toBe(HealthStatus.Unhealthy);
    expect(report.problems).toEqual(['memory usage 95.0% exceeds threshold 90.0%']);
  });

  it('TestHealthReportEvaluateHighCPU', () => {
    const report = new HealthReport({ memoryUsage: 100, memoryLimit: 1000, cpuPercent: 98.0 });
    report.evaluate(DefaultHealthThresholds);
    expect(report.status).toBe(HealthStatus.Unhealthy);
    expect(report.problems).toEqual(['CPU usage 98.0% exceeds threshold 95.0%']);
  });

  it('TestHealthReportEvaluateOrphans', () => {
    const report = new HealthReport({
      memoryUsage: 100,
      memoryLimit: 1000,
      orphanCount: 3,
      orphanPids: [100, 200, 300],
    });
    report.evaluate(DefaultHealthThresholds);
    expect(report.status).toBe(HealthStatus.Unhealthy);
    expect(report.problems).toEqual(['3 orphan processes detected (max 0 allowed)']);
  });

  it('TestHealthReportEvaluateZombies', () => {
    const report = new HealthReport({ memoryUsage: 100, memoryLimit: 1000, zombieCount: 1, zombiePids: [999] });
    report.evaluate(DefaultHealthThresholds);
    expect(report.status).toBe(HealthStatus.Unhealthy);
    expect(report.problems).toEqual(['1 zombie processes detected (max 0 allowed)']);
  });

  it('TestHealthReportSummary', () => {
    const report = new HealthReport({
      containerId: 'abc123',
      status: HealthStatus.Healthy,
      processCount: 5,
      memoryUsage: 1024 * 1024 * 100,
      memoryLimit: 1024 * 1024 * 512,
      cpuPercent: 25.5,
    });
    const summary = report.summary();
    expect(summary).toContain('healthy');
    expect(summary).toContain('5 processes');
    expect(summary).toBe('healthy: 5 processes, 19.5% memory, 25.5% CPU');
  });

  it('TestHealthReportSummaryWithProblems', () => {
    const report = new HealthReport({
      containerId: 'abc123',
      status: HealthStatus.Unhealthy,
      problems: ['High memory usage'],
    });
    expect(report.summary()).toBe('unhealthy: 1 problem found');
  });
});

describe('HealthThresholds and options', () => {
  it('TestHealthThresholdsStruct', () => {
    const thresholds: Partial<HealthThresholds> = { maxMemoryPercent: 80.0, maxCpuPercent: 75.0 };
    expect(thresholds.maxMemoryPercent).toBeGreaterThan(0);
    expect(thresholds.maxCpuPercent).toBeGreaterThan(0);
  });

  it('TestHealthThresholdsDefaults', () => {
    expect(DefaultHealthThresholds.maxMemoryPercent).toBe(90.0);
    expect(DefaultHealthThresholds.maxCpuPercent).toBe(95.0);
    expect(DefaultHealthThresholds.maxOrphanCount).toBe(0);
    expect(DefaultHealthThresholds.maxZombieCount).toBe(0);
  });

  it('TestHealthThresholdsCustom', () => {
    const thresholds: HealthThresholds = {
      maxMemoryPercent: 80.0,
      maxCpuPercent: 75.0,
      maxOrphanCount: 5,
      maxZombieCount: 3,
    };
    expect(thresholds).toEqual({ maxMemoryPercent: 80, maxCpuPercent: 75, maxOrphanCount: 5, maxZombieCount: 3 });
  });

  it('TestHealthCheckOptionsStruct', () => {
    const opts: HealthCheckOptions = { thresholds: { ...DefaultHealthThresholds } };
    expect(opts.thresholds).toBeDefined();
  });

  it('TestHealthCheckOptionsWithThresholds', () => {
    const opts: HealthCheckOptions = {
      thresholds: { maxMemoryPercent: 50.0, maxCpuPercent: 0, maxOrphanCount: 0, maxZombieCount: 0 },
    };
    expect(opts.thresholds?.maxMemoryPercent).toBe(50.0);
  });

  it('TestHealthCheckOptionsFields', () => {
    const opts: HealthCheckOptions = { checkProcesses: true, checkNetwork: true };
    expect(opts.checkProcesses).toBe(true);
    expect(opts.checkNetwork).toBe(true);
  });

  it('calculates the CPU percentage like the Docker CLI', () => {
    const stats = {
      cpu_stats: { cpu_usage: { total_usage: 300, percpu_usage: [1, 1, 1, 1] }, system_cpu_usage: 3000 },
      precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
    } as unknown as Parameters<typeof calculateCpuPercent>[0];
    expect(calculateCpuPercent(stats)).toBeCloseTo(40);
    const idle = {
      cpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
      precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
    } as unknown as Parameters<typeof calculateCpuPercent>[0];
    expect(calculateCpuPercent(idle)).toBe(0);
  });
});
