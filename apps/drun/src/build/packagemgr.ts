/** Package manager of a base image (Go `build.PackageManager`). */
export const PackageManager = {
  Unknown: 0,
  Apt: 1,
  Apk: 2,
  Yum: 3,
  Dnf: 4,
} as const;
export type PackageManager = (typeof PackageManager)[keyof typeof PackageManager];

/** Go `PackageManager.String()`. */
export function packageManagerString(pm: PackageManager): string {
  switch (pm) {
    case PackageManager.Apt:
      return 'apt';
    case PackageManager.Apk:
      return 'apk';
    case PackageManager.Yum:
      return 'yum';
    case PackageManager.Dnf:
      return 'dnf';
    default:
      return 'unknown';
  }
}

const APT_IMAGES = ['debian', 'ubuntu', 'golang', 'python', 'node', 'rust', 'distroless/base-debian'];
const APK_IMAGES = ['alpine'];
const YUM_IMAGES = ['centos', 'amazonlinux'];
const DNF_IMAGES = ['fedora', 'rockylinux', 'almalinux', 'ubi'];

/** Guesses the package manager from the image reference (`golang:1.22-alpine` → apk). */
export function detectPackageManager(image: string): PackageManager {
  const imageName = extractImageName(image);

  if (image.includes('-alpine') || image.includes(':alpine')) {
    return PackageManager.Apk;
  }

  for (const img of APK_IMAGES) {
    if (imageName.startsWith(img)) {
      return PackageManager.Apk;
    }
  }

  for (const img of APT_IMAGES) {
    if (imageName.startsWith(img) || imageName.includes(img)) {
      return PackageManager.Apt;
    }
  }

  for (const img of YUM_IMAGES) {
    if (imageName.startsWith(img)) {
      return PackageManager.Yum;
    }
  }

  for (const img of DNF_IMAGES) {
    if (imageName.startsWith(img) || imageName.includes(`/${img}`)) {
      return PackageManager.Dnf;
    }
  }

  return PackageManager.Unknown;
}

/** The repository name without registry, path and tag (`docker.io/library/ubuntu:22.04` → `ubuntu`). */
export function extractImageName(input: string): string {
  let image = input;
  const colon = image.lastIndexOf(':');
  if (colon !== -1) {
    const afterColon = image.slice(colon + 1);
    if (!afterColon.includes('/')) {
      image = image.slice(0, colon);
    }
  }

  const slash = image.lastIndexOf('/');
  if (slash !== -1) {
    image = image.slice(slash + 1);
  }

  return image;
}

/** The shell command that installs `packages` with the given package manager (empty when unknown). */
export function generateInstallCommand(pm: PackageManager, packages: readonly string[]): string {
  if (packages.length === 0) {
    return '';
  }

  const pkgList = packages.join(' ');

  switch (pm) {
    case PackageManager.Apt:
      return `apt-get update && apt-get install -y --no-install-recommends ${pkgList} && rm -rf /var/lib/apt/lists/*`;
    case PackageManager.Apk:
      return `apk add --no-cache ${pkgList}`;
    case PackageManager.Yum:
      return `yum install -y ${pkgList} && yum clean all`;
    case PackageManager.Dnf:
      return `dnf install -y ${pkgList} && dnf clean all`;
    default:
      return '';
  }
}
