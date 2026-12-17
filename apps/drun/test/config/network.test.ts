import { describe, expect, it } from 'vitest';
import { NetworkConfig, NetworkMode, PortBinding, parsePortBinding } from '@/config/network';

describe('NetworkConfig', () => {
  it.each([
    ['bridge', false],
    ['host', false],
    ['none', false],
    ['', false],
    ['invalid', true],
    ['BRIDGE', true],
  ])('validates mode %j', (mode, wantErr) => {
    const nc = new NetworkConfig({ mode });
    if (wantErr) {
      expect(() => nc.validate()).toThrow();
    } else {
      expect(() => nc.validate()).not.toThrow();
    }
  });

  it('rejects joining networks in host mode', () => {
    const nc = new NetworkConfig({ mode: 'host', join: ['mynet'] });
    expect(() => nc.validate()).toThrow(/cannot join networks/);
  });

  it.each([
    ['bridge', NetworkMode.Bridge],
    ['host', NetworkMode.Host],
    ['none', NetworkMode.None],
    ['', NetworkMode.Bridge],
  ])('gets mode %j', (mode, expected) => {
    expect(new NetworkConfig({ mode }).getMode()).toBe(expected);
  });
});

describe('parsePortBinding', () => {
  it('parses a single port', () => {
    const pb = parsePortBinding('8080');
    expect(pb.hostIp).toBe('0.0.0.0');
    expect(pb.hostPort).toBe('8080');
    expect(pb.containerPort).toBe('8080');
    expect(pb.protocol).toBe('tcp');
  });

  it('parses a mapping', () => {
    const pb = parsePortBinding('8080:80');
    expect(pb.hostIp).toBe('0.0.0.0');
    expect(pb.hostPort).toBe('8080');
    expect(pb.containerPort).toBe('80');
    expect(pb.protocol).toBe('tcp');
  });

  it('parses a mapping with an IP', () => {
    const pb = parsePortBinding('127.0.0.1:8080:80');
    expect(pb.hostIp).toBe('127.0.0.1');
    expect(pb.hostPort).toBe('8080');
    expect(pb.containerPort).toBe('80');
    expect(pb.protocol).toBe('tcp');
  });

  it('parses UDP', () => {
    const pb = parsePortBinding('8080:80/udp');
    expect(pb.hostIp).toBe('0.0.0.0');
    expect(pb.hostPort).toBe('8080');
    expect(pb.containerPort).toBe('80');
    expect(pb.protocol).toBe('udp');
  });

  it('parses ranges', () => {
    const pb = parsePortBinding('8080-8090:80-90');
    expect(pb.hostPort).toBe('8080-8090');
    expect(pb.containerPort).toBe('80-90');
  });

  it.each([
    ['abc', 'invalid port number: abc'],
    ['99999', 'port out of range: 99999'],
    ['a:b:c:d', 'invalid port format: a:b:c:d'],
    ['8080/sctp', 'invalid protocol "sctp"'],
  ])('rejects %s', (input, message) => {
    expect(() => parsePortBinding(input)).toThrow(message);
  });

  it('formats a TCP binding', () => {
    const pb = new PortBinding({ hostIp: '127.0.0.1', hostPort: '8080', containerPort: '80', protocol: 'tcp' });
    expect(pb.toString()).toBe('127.0.0.1:8080:80');
  });

  it('formats a UDP binding', () => {
    const pb = new PortBinding({ hostIp: '0.0.0.0', hostPort: '8080', containerPort: '80', protocol: 'udp' });
    expect(pb.toString()).toBe('0.0.0.0:8080:80/udp');
  });
});
