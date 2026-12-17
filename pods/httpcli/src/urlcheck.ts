/**
 * SSRF guard of the original Go pod. Reproduces net/url.Parse + URL.Hostname() and net.ParseIP closely enough that
 * the same URLs are blocked (including the ones Go's parser rejects, which are blocked "on parse error").
 */

const METADATA_HOSTS = ['169.254.169.254', 'metadata.google.internal', 'metadata.internal'];

class UrlParseError extends Error {}

function isHex(char: string): boolean {
  return /^[0-9a-fA-F]$/.test(char);
}

function isAlnum(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39);
}

/** net/url shouldEscape for the host and zone modes (only called for ASCII). */
function shouldEscapeHost(code: number): boolean {
  if (isAlnum(code)) return false;
  if ("!$&'()*+,;=:[]<>\"".includes(String.fromCharCode(code))) return false;
  if ('-_.~'.includes(String.fromCharCode(code))) return false;
  return true;
}

type EscapeMode = 'host' | 'zone' | 'path' | 'fragment' | 'userinfo';

/** net/url unescape: validates escapes for the mode and decodes them. */
function unescape(input: string, mode: EscapeMode): string {
  let out = '';
  for (let i = 0; i < input.length; ) {
    const char = input[i];
    if (char === '%') {
      if (i + 2 >= input.length || !isHex(input[i + 1]) || !isHex(input[i + 2])) {
        throw new UrlParseError(`invalid URL escape ${JSON.stringify(input.slice(i, i + 3))}`);
      }
      const escape = input.slice(i, i + 3);
      const high = parseInt(input[i + 1], 16);
      const byte = parseInt(input.slice(i + 1, i + 3), 16);
      if (mode === 'host' && high < 8 && escape !== '%25') {
        throw new UrlParseError(`invalid URL escape ${JSON.stringify(escape)}`);
      }
      if (mode === 'zone' && escape !== '%25' && byte !== 0x20 && shouldEscapeHost(byte)) {
        throw new UrlParseError(`invalid URL escape ${JSON.stringify(escape)}`);
      }
      out += String.fromCharCode(byte);
      i += 3;
      continue;
    }
    const code = char.charCodeAt(0);
    if ((mode === 'host' || mode === 'zone') && code < 0x80 && shouldEscapeHost(code)) {
      throw new UrlParseError(`invalid character ${JSON.stringify(char)} in host name`);
    }
    out += char;
    i += 1;
  }
  return out;
}

function validOptionalPort(port: string): boolean {
  if (port === '') return true;
  if (port[0] !== ':') return false;
  return /^[0-9]*$/.test(port.slice(1));
}

function validUserinfo(userinfo: string): boolean {
  for (const char of userinfo) {
    const code = char.codePointAt(0) ?? 0;
    if (isAlnum(code)) continue;
    if ("-._:~!$&'()*+,;=%@".includes(char)) continue;
    return false;
  }
  return true;
}

function parseHost(host: string): string {
  if (host.startsWith('[')) {
    const close = host.lastIndexOf(']');
    if (close < 0) throw new UrlParseError("missing ']' in host");
    const colonPort = host.slice(close + 1);
    if (!validOptionalPort(colonPort)) throw new UrlParseError(`invalid port ${JSON.stringify(colonPort)} after host`);
    const port = unescape(colonPort, 'host');
    const hostname = host.slice(1, close);
    const zone = hostname.indexOf('%25');
    const literal =
      zone >= 0 ? unescape(hostname.slice(0, zone), 'host') + unescape(hostname.slice(zone), 'zone') : unescape(hostname, 'host');
    // Only a valid IPv6 address may be enclosed in brackets (net/url since the CVE-2025-47912 fix).
    const address = parseAddr(literal);
    if (!address || address.is4) throw new UrlParseError('invalid IP-literal');
    return `[${literal}]${port}`;
  }
  const colon = host.lastIndexOf(':');
  if (colon !== -1) {
    const colonPort = host.slice(colon);
    if (!validOptionalPort(colonPort)) throw new UrlParseError(`invalid port ${JSON.stringify(colonPort)} after host`);
  }
  return unescape(host, 'host');
}

function parseAuthority(authority: string): string {
  const at = authority.lastIndexOf('@');
  const host = parseHost(at < 0 ? authority : authority.slice(at + 1));
  if (at < 0) return host;
  const userinfo = authority.slice(0, at);
  if (!validUserinfo(userinfo)) throw new UrlParseError('net/url: invalid userinfo');
  const separator = userinfo.indexOf(':');
  if (separator < 0) {
    unescape(userinfo, 'userinfo');
  } else {
    unescape(userinfo.slice(0, separator), 'userinfo');
    unescape(userinfo.slice(separator + 1), 'userinfo');
  }
  return host;
}

function getScheme(raw: string): { scheme: string; rest: string } {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)) continue;
    if ((code >= 0x30 && code <= 0x39) || raw[i] === '+' || raw[i] === '-' || raw[i] === '.') {
      if (i === 0) return { scheme: '', rest: raw };
      continue;
    }
    if (raw[i] === ':') {
      if (i === 0) throw new UrlParseError('missing protocol scheme');
      return { scheme: raw.slice(0, i), rest: raw.slice(i + 1) };
    }
    return { scheme: '', rest: raw };
  }
  return { scheme: '', rest: raw };
}

function containsCtlByte(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** url.Parse(raw).Host, throwing where Go returns an error. */
function parseUrlHost(raw: string): string {
  const hash = raw.indexOf('#');
  const withoutFragment = hash >= 0 ? raw.slice(0, hash) : raw;
  const fragment = hash >= 0 ? raw.slice(hash + 1) : '';

  if (containsCtlByte(withoutFragment)) throw new UrlParseError('net/url: invalid control character in URL');
  let host = '';
  if (withoutFragment !== '*') {
    const parsed = getScheme(withoutFragment);
    const scheme = parsed.scheme.toLowerCase();
    let rest = parsed.rest;
    if (rest.endsWith('?') && rest.split('?').length - 1 === 1) {
      rest = rest.slice(0, -1);
    } else {
      const query = rest.indexOf('?');
      if (query >= 0) rest = rest.slice(0, query);
    }

    let opaque = false;
    if (!rest.startsWith('/')) {
      if (scheme !== '') {
        opaque = true;
      } else {
        const slash = rest.indexOf('/');
        const segment = slash >= 0 ? rest.slice(0, slash) : rest;
        if (segment.includes(':')) throw new UrlParseError('first path segment in URL cannot contain colon');
      }
    }

    if (!opaque) {
      if ((scheme !== '' || !rest.startsWith('///')) && rest.startsWith('//')) {
        let authority = rest.slice(2);
        rest = '';
        const slash = authority.indexOf('/');
        if (slash >= 0) {
          rest = authority.slice(slash);
          authority = authority.slice(0, slash);
        }
        host = parseAuthority(authority);
      }
      unescape(rest, 'path');
    }
  }
  if (fragment !== '') unescape(fragment, 'fragment');
  return host;
}

/** URL.Hostname(): the host without the port and without IPv6 brackets. */
function hostnameOf(hostPort: string): string {
  let host = hostPort;
  const colon = host.lastIndexOf(':');
  if (colon !== -1 && validOptionalPort(host.slice(colon))) host = host.slice(0, colon);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host;
}

/** url.Parse(raw).Hostname(), or null when Go's url.Parse fails. */
export function goUrlHostname(raw: string): string | null {
  try {
    return hostnameOf(parseUrlHost(raw));
  } catch (error) {
    if (error instanceof UrlParseError) return null;
    throw error;
  }
}

interface ParsedAddr {
  bytes: number[];
  is4: boolean;
  zone: string;
}

function parseIPv4Fields(input: string): number[] | null {
  const fields: number[] = [];
  let value = 0;
  let digits = 0;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char >= '0' && char <= '9') {
      if (digits === 1 && value === 0) return null;
      value = value * 10 + Number(char);
      digits += 1;
      if (value > 255) return null;
    } else if (char === '.') {
      if (i === 0 || i === input.length - 1 || input[i - 1] === '.') return null;
      if (fields.length === 3) return null;
      fields.push(value);
      value = 0;
      digits = 0;
    } else {
      return null;
    }
  }
  if (fields.length < 3) return null;
  fields.push(value);
  return fields;
}

function parseIPv6(input: string): ParsedAddr | null {
  let text = input;
  let zone = '';
  const percent = text.indexOf('%');
  if (percent !== -1) {
    zone = text.slice(percent + 1);
    text = text.slice(0, percent);
    if (zone === '') return null;
  }
  const ip = new Array<number>(16).fill(0);
  let ellipsis = -1;
  if (text.length >= 2 && text[0] === ':' && text[1] === ':') {
    ellipsis = 0;
    text = text.slice(2);
    if (text.length === 0) return { bytes: ip, is4: false, zone };
  }

  let i = 0;
  while (i < 16) {
    let offset = 0;
    let acc = 0;
    for (; offset < text.length; offset++) {
      const char = text[offset];
      if (!isHex(char)) break;
      acc = acc * 16 + parseInt(char, 16);
      if (offset > 3) return null;
      if (acc > 0xffff) return null;
    }
    if (offset === 0) return null;

    if (offset < text.length && text[offset] === '.') {
      if (ellipsis < 0 && i !== 12) return null;
      if (i + 4 > 16) return null;
      const v4 = parseIPv4Fields(text);
      if (!v4) return null;
      ip.splice(i, 4, ...v4);
      text = '';
      i += 4;
      break;
    }

    ip[i] = acc >> 8;
    ip[i + 1] = acc & 0xff;
    i += 2;

    text = text.slice(offset);
    if (text.length === 0) break;
    if (text[0] !== ':') return null;
    if (text.length === 1) return null;
    text = text.slice(1);
    if (text[0] === ':') {
      if (ellipsis >= 0) return null;
      ellipsis = i;
      text = text.slice(1);
      if (text.length === 0) break;
    }
  }

  if (text.length !== 0) return null;
  if (i < 16) {
    if (ellipsis < 0) return null;
    const gap = 16 - i;
    for (let j = i - 1; j >= ellipsis; j--) ip[j + gap] = ip[j];
    for (let j = ellipsis; j < ellipsis + gap; j++) ip[j] = 0;
  } else if (ellipsis >= 0) {
    return null;
  }
  return { bytes: ip, is4: false, zone };
}

/** netip.ParseAddr. */
function parseAddr(input: string): ParsedAddr | null {
  for (const char of input) {
    if (char === '.') {
      const fields = parseIPv4Fields(input);
      if (!fields) return null;
      return { bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...fields], is4: true, zone: '' };
    }
    if (char === ':') return parseIPv6(input);
    if (char === '%') return null;
  }
  return null;
}

/** net.ParseIP: a 16-byte address, or null (zones are rejected). */
export function parseIP(input: string): number[] | null {
  const address = parseAddr(input);
  if (!address || address.zone !== '') return null;
  return address.bytes;
}

function to4(ip: number[]): number[] | null {
  const mapped = ip.slice(0, 10).every((byte) => byte === 0) && ip[10] === 0xff && ip[11] === 0xff;
  return mapped ? ip.slice(12) : null;
}

export function isLoopback(ip: number[]): boolean {
  const v4 = to4(ip);
  if (v4) return v4[0] === 127;
  return ip.slice(0, 15).every((byte) => byte === 0) && ip[15] === 1;
}

export function isPrivate(ip: number[]): boolean {
  const v4 = to4(ip);
  if (v4) return v4[0] === 10 || (v4[0] === 172 && (v4[1] & 0xf0) === 16) || (v4[0] === 192 && v4[1] === 168);
  return (ip[0] & 0xfe) === 0xfc;
}

export function isLinkLocalUnicast(ip: number[]): boolean {
  const v4 = to4(ip);
  if (v4) return v4[0] === 169 && v4[1] === 254;
  return ip[0] === 0xfe && (ip[1] & 0xc0) === 0x80;
}

export function isInternalURL(rawURL: string): boolean {
  const host = goUrlHostname(rawURL);
  if (host === null) return true; // Block on parse error

  // Check for localhost variants
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;

  // Check for AWS/GCP/Azure metadata endpoints
  if (METADATA_HOSTS.includes(host)) return true;

  // Check for private IP ranges
  const ip = parseIP(host);
  if (ip && (isLoopback(ip) || isPrivate(ip) || isLinkLocalUnicast(ip))) return true;

  return false;
}
