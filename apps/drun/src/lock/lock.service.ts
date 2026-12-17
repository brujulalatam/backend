import { Injectable } from '@nestjs/common';
import { Lock } from '@/lock/lock';

/** Nest facade of the `lock` package. */
@Injectable()
export class LockService {
  /** `lock.New(path)`. */
  newLock(path: string): Lock {
    return new Lock(path);
  }
}
