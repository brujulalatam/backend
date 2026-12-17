import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PUBLISH_HOST_IP,
  NetworkConfig,
  NetworkMode,
  PortBinding,
  dockerPortBindings,
  parsePortBinding,
  publishesContainerPort,
} from '@/config/network';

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
    // Go defaulted to 0.0.0.0; drun now publishes on loopback unless the spec names an address.
    expect(pb.hostIp).toBe('127.0.0.1');
    expect(pb.hostPort).toBe('8080');
    expect(pb.containerPort).toBe('8080');
    expect(pb.protocol).toBe('tcp');
  });

  it('parses a mapping', () => {
    const pb = parsePortBinding('8080:80');
    expect(pb.hostIp).toBe('127.0.0.1');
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
    expect(pb.hostIp).toBe('127.0.0.1');
    expect(pb.hostPort).toBe('8080');
    expect(pb.containerPort).toBe('80');
    expect(pb.protocol).toBe('udp');
  });

  it('keeps an explicit address, including 0.0.0.0', () => {
    expect(parsePortBinding('0.0.0.0:8080:80').hostIp).toBe('0.0.0.0');
    expect(parsePortBinding('192.168.1.5:8080:80').hostIp).toBe('192.168.1.5');
  });

  it('treats an empty address as not given', () => {
    expect(parsePortBinding(':8080:80').hostIp).toBe('127.0.0.1');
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

describe('dockerPortBindings', () => {
  it('uses loopback as the default host address', () => {
    expect(DEFAULT_PUBLISH_HOST_IP).toBe('127.0.0.1');
  });

  it('binds a bare port to 127.0.0.1', () => {
    expect(dockerPortBindings(['5000'])).toEqual({
      exposedPorts: { '5000/tcp': {} },
      portBindings: { '5000/tcp': [{ HostIp: '127.0.0.1', HostPort: '5000' }] },
    });
  });

  it('binds host:container to 127.0.0.1', () => {
    expect(dockerPortBindings(['8080:80']).portBindings).toEqual({
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }],
    });
  });

  it('keeps an explicit address and the protocol', () => {
    expect(dockerPortBindings(['0.0.0.0:8080:80', '10.0.0.2:5353:53/udp'])).toEqual({
      exposedPorts: { '80/tcp': {}, '53/udp': {} },
      portBindings: {
        '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }],
        '53/udp': [{ HostIp: '10.0.0.2', HostPort: '5353' }],
      },
    });
  });

  it('keeps several bindings of one container port', () => {
    expect(dockerPortBindings(['8080:80', '127.0.0.1:9090:80']).portBindings['80/tcp']).toEqual([
      { HostIp: '127.0.0.1', HostPort: '8080' },
      { HostIp: '127.0.0.1', HostPort: '9090' },
    ]);
  });

  it('expands ranges port by port', () => {
    expect(dockerPortBindings(['8080-8081:80-81']).portBindings).toEqual({
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }],
      '81/tcp': [{ HostIp: '127.0.0.1', HostPort: '8081' }],
    });
    expect(dockerPortBindings(['8080-8090:80']).portBindings).toEqual({
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080-8090' }],
    });
  });

  it.each([
    ['abc', 'invalid port binding "abc": invalid port number: abc'],
    ['8080-8081:80-82', 'invalid port binding "8080-8081:80-82": host and container port ranges differ in size'],
    ['9-8:80', 'invalid port binding "9-8:80": empty port range'],
  ])('rejects %s', (spec, message) => {
    expect(() => dockerPortBindings([spec])).toThrow(message);
  });
});

describe('publishesContainerPort', () => {
  it('matches container ports and ranges', () => {
    expect(publishesContainerPort(['0.0.0.0:6389:6389'], 6389)).toBe(true);
    expect(publishesContainerPort(['7000-7400:6000-6400'], 6389)).toBe(true);
    expect(publishesContainerPort(['8080:80'], 6389)).toBe(false);
    expect(publishesContainerPort(['not-a-port'], 6389)).toBe(false);
  });
});
