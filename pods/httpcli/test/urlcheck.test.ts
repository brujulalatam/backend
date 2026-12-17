import { describe, expect, it } from 'vitest';
import { goUrlHostname, isInternalURL, parseIP } from '@/urlcheck';

describe('isInternalURL (Go net/url + net.ParseIP semantics)', () => {
  it.each([
    'http://localhost/',
    'http://localhost:8080/path',
    'http://127.0.0.1/',
    'http://127.1.2.3/',
    'http://[::1]:9876/',
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.internal/',
    'http://10.0.0.5/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.168.1.1/',
    'http://169.254.10.10/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://user:pass@127.0.0.1/',
  ])('blocks %s', (url) => {
    expect(isInternalURL(url)).toBe(true);
  });

  it.each([
    'http://example.com/%zz',
    'http://exa mple.com/',
    'http://example.com:80a/',
    'http://[::1/',
    'http://[example.com]/',
    'http://[127.0.0.1]/',
    ':missing-scheme',
    'http://example.com/\n',
    'a b:c/d',
    'http://%41dmin.example.com/',
    'http://ex@mple@host^/',
  ])('blocks %s because Go cannot parse it', (url) => {
    expect(isInternalURL(url)).toBe(true);
  });

  it.each([
    'https://example.com/',
    'https://api.github.com/repos?q=1#frag',
    'http://8.8.8.8/',
    'http://172.32.0.1/',
    'http://[2001:db8::1]:443/',
    'example.com',
    'http:example.com',
    // Gaps the Go pod has too (kept for fidelity): case-sensitive "localhost", 0.0.0.0, leading-zero IPv4
    // and zoned IPv6 literals are not recognized as internal.
    'http://LOCALHOST/',
    'http://0.0.0.0/',
    'http://127.000.0.1/',
    'http://[fe80::1%25eth0]/',
  ])('allows %s', (url) => {
    expect(isInternalURL(url)).toBe(false);
  });

  it('extracts the hostname like URL.Hostname()', () => {
    expect(goUrlHostname('http://user@[::1]:80/x')).toBe('::1');
    expect(goUrlHostname('https://Example.COM:8443')).toBe('Example.COM');
    expect(goUrlHostname('http://::1/')).toBe(':');
    expect(goUrlHostname('*')).toBe('');
    expect(goUrlHostname('http://example.com/%zz')).toBeNull();
  });

  it('parses IPs like net.ParseIP', () => {
    expect(parseIP('1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 1, 2, 3, 4]);
    expect(parseIP('::1')?.[15]).toBe(1);
    expect(parseIP('2001:db8::')?.slice(0, 4)).toEqual([0x20, 0x01, 0x0d, 0xb8]);
    expect(parseIP('::ffff:1.2.3.4')?.slice(10)).toEqual([255, 255, 1, 2, 3, 4]);
    for (const bad of ['01.2.3.4', '1.2.3', '1.2.3.4.5', '256.1.1.1', '1::2::3', 'fe80::1%eth0', '12345::', 'example.com', '']) {
      expect(parseIP(bad)).toBeNull();
    }
  });
});
