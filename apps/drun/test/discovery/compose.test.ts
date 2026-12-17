import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ComposeDiscovery } from '@/discovery/compose';
import { Display } from '@/discovery/display';
import { setEnv, tempDir, unsetEnv } from '@test/support/testutil';

function writeCompose(content: string, name = 'docker-compose.yml'): string {
  const path = join(tempDir(), name);
  writeFileSync(path, content);
  return path;
}

describe('compose discovery', () => {
  it('ComposeDiscoveryNew', () => {
    expect(new ComposeDiscovery()).toBeDefined();
  });

  it('FindComposeFile', () => {
    const dir = tempDir();
    const path = join(dir, 'docker-compose.yml');
    writeFileSync(path, "version: '3'\n");
    expect(new ComposeDiscovery().findComposeFile(dir)).toBe(path);
  });

  it('FindComposeFileYamlExtension', () => {
    const dir = tempDir();
    const path = join(dir, 'docker-compose.yaml');
    writeFileSync(path, "version: '3'\n");
    expect(new ComposeDiscovery().findComposeFile(dir)).toBe(path);
  });

  it('FindComposeFileComposeYml', () => {
    const dir = tempDir();
    const path = join(dir, 'compose.yml');
    writeFileSync(path, "version: '3'\n");
    expect(new ComposeDiscovery().findComposeFile(dir)).toBe(path);
  });

  it('FindComposeFilePriority', () => {
    const dir = tempDir();
    const dcPath = join(dir, 'docker-compose.yml');
    writeFileSync(dcPath, "version: '3'\n");
    writeFileSync(join(dir, 'compose.yml'), "version: '3'\n");
    expect(new ComposeDiscovery().findComposeFile(dir)).toBe(dcPath);
  });

  it('FindComposeFileNotFound', () => {
    expect(new ComposeDiscovery().findComposeFile(tempDir())).toBe('');
  });

  it('ParseComposeServices', () => {
    const path = writeCompose(`
version: '3'
services:
  web:
    image: nginx:latest
    ports:
      - "8080:80"
  db:
    image: postgres:15
    environment:
      POSTGRES_PASSWORD: secret
  redis:
    image: redis:alpine
`);
    const compose = new ComposeDiscovery().parse(path);
    expect(Object.keys(compose.services)).toHaveLength(3);
    expect(compose.services).toHaveProperty('web');
    expect(compose.services).toHaveProperty('db');
    expect(compose.services).toHaveProperty('redis');
    expect(compose.services.web?.image).toBe('nginx:latest');
    expect(compose.services.db?.image).toBe('postgres:15');
    expect(compose.services.db?.environment).toEqual(['POSTGRES_PASSWORD=secret']);
    expect(compose.version).toBe('3');
    expect(compose.path).toBe(path);
  });

  it('ParseComposeNetworks', () => {
    const path = writeCompose(`
version: '3'
services:
  web:
    image: nginx
    networks:
      - frontend
      - backend
networks:
  frontend:
    driver: bridge
  backend:
    driver: bridge
    internal: true
`);
    const compose = new ComposeDiscovery().parse(path);
    expect(Object.keys(compose.networks)).toHaveLength(2);
    expect(compose.networks).toHaveProperty('frontend');
    expect(compose.networks).toHaveProperty('backend');
    expect(compose.networks.backend?.internal).toBe(true);
    expect(compose.getServiceNetworks('web')).toEqual(['frontend', 'backend']);
  });

  it('ParseComposeVolumes', () => {
    const path = writeCompose(`
version: '3'
services:
  db:
    image: postgres
    volumes:
      - db-data:/var/lib/postgresql/data
volumes:
  db-data:
`);
    const compose = new ComposeDiscovery().parse(path);
    expect(Object.keys(compose.volumes)).toHaveLength(1);
    expect(compose.volumes).toHaveProperty('db-data');
    expect(compose.services.db?.volumes).toEqual(['db-data:/var/lib/postgresql/data']);
  });

  it.each([
    ['/home/user/myproject', 'myproject'],
    ['/var/www/my-app', 'my-app'],
    ['/projects/test_project', 'test_project'],
  ])('ComposeProjectName %s', (dir, expected) => {
    unsetEnv('COMPOSE_PROJECT_NAME');
    expect(new ComposeDiscovery().projectName(dir)).toBe(expected);
  });

  it('ComposeProjectNameFromEnv', () => {
    setEnv('COMPOSE_PROJECT_NAME', 'custom-name');
    expect(new ComposeDiscovery().projectName(tempDir())).toBe('custom-name');
  });

  it('ComposeServicePorts', () => {
    const path = writeCompose(`
version: '3'
services:
  web:
    image: nginx
    ports:
      - "8080:80"
      - "443:443"
      - "3000"
`);
    expect(new ComposeDiscovery().parse(path).services.web?.ports).toHaveLength(3);
  });

  it('ComposeServiceEnvironment', () => {
    const path = writeCompose(`
version: '3'
services:
  app:
    image: myapp
    environment:
      - DEBUG=true
      - API_KEY=secret
`);
    expect(new ComposeDiscovery().parse(path).services.app?.environment).toContain('DEBUG=true');
  });

  it('ComposeServiceDependsOn', () => {
    const path = writeCompose(`
version: '3'
services:
  web:
    image: nginx
    depends_on:
      - db
      - redis
  db:
    image: postgres
  redis:
    image: redis
`);
    const service = new ComposeDiscovery().parse(path).services.web;
    expect(service?.dependsOn).toContain('db');
    expect(service?.dependsOn).toContain('redis');
  });

  it('ComposeNetworkName', () => {
    const cd = new ComposeDiscovery();
    expect(cd.networkName('myproject', 'default')).toBe('myproject_default');
    expect(cd.networkName('myproject', 'backend')).toBe('myproject_backend');
  });

  it('ComposeServiceContainerName', () => {
    const path = writeCompose(`
version: '3'
services:
  web:
    image: nginx
    container_name: my-custom-nginx
`);
    expect(new ComposeDiscovery().parse(path).services.web?.containerName).toBe('my-custom-nginx');
  });

  it('ComposeInvalidYAML', () => {
    const path = writeCompose('invalid: yaml: content:');
    expect(() => new ComposeDiscovery().parse(path)).toThrow(/^failed to parse compose file: /);
  });

  it('ComposeFileMissing', () => {
    expect(() => new ComposeDiscovery().parse('/nonexistent/docker-compose.yml')).toThrow(
      /^failed to read compose file: /,
    );
  });

  it('Map forms of environment, networks and depends_on', () => {
    const path = writeCompose(`
services:
  app:
    image: myapp
    environment:
      DEBUG: true
      PORT: 8080
      EMPTY:
    networks:
      front:
        aliases: [app]
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres
`);
    const compose = new ComposeDiscovery().parse(path);
    expect(compose.services.app?.environment).toEqual(['DEBUG=true', 'PORT=8080', 'EMPTY']);
    expect(compose.services.app?.networks).toEqual(['front']);
    expect(compose.services.app?.dependsOn).toEqual(['db']);
    expect(compose.getServiceNetworks('db')).toEqual(['default']);
    expect(compose.getServiceNetworks('missing')).toBeUndefined();
    expect(compose.serviceNames()).toEqual(['app', 'db']);
  });

  it('Type mismatches fail like yaml.v3', () => {
    const path = writeCompose('services:\n  - web\n');
    expect(() => new ComposeDiscovery().parse(path)).toThrow(/cannot unmarshal !!seq into map/);
  });

  it('Discover returns undefined without a compose file and formats a parsed file', () => {
    const cd = new ComposeDiscovery();
    expect(cd.discover(tempDir())).toBeUndefined();

    const path = writeCompose("version: '3'\nservices:\n  web:\n    image: nginx\nvolumes:\n  data:\n");
    const compose = cd.discover(join(path, '..'));
    expect(new Display().formatComposeFile(compose!)).toBe(
      `Compose File: ${path}\nVersion: 3\n\nServices:\n  - web (nginx)\n\nVolumes:\n  - data\n`,
    );
  });
});
