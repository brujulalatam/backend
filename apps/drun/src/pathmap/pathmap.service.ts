import { Injectable } from '@nestjs/common';
import { Mapper, type MapperOption, type Mount, withHostRoot, withWorkdir } from '@/pathmap/pathmap';

/** Nest facade of the `pathmap` package. */
@Injectable()
export class PathmapService {
  newMapper(mounts: readonly Mount[] | null | undefined, ...opts: MapperOption[]): Mapper {
    return new Mapper(mounts, ...opts);
  }

  withWorkdir(workdir: string): MapperOption {
    return withWorkdir(workdir);
  }

  withHostRoot(root: string): MapperOption {
    return withHostRoot(root);
  }
}
