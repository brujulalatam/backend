import { Injectable } from '@nestjs/common';
import {
  type Command,
  DebugContext,
  DebugOptions,
  DebugPrompt,
  getHelpText,
  isDebugCommand,
  parseCommand,
  Session,
  SessionState,
} from '@/debug/session';
import type { DockerClient } from '@/runtime/docker-client';

/** Nest facade of the `debug` package. */
@Injectable()
export class DebugService {
  newSession(client: DockerClient | null): Session {
    return new Session(client);
  }

  newSessionState(): SessionState {
    return new SessionState();
  }

  newDebugContext(): DebugContext {
    return new DebugContext();
  }

  newDebugOptions(): DebugOptions {
    return new DebugOptions();
  }

  newDebugPrompt(): DebugPrompt {
    return new DebugPrompt();
  }

  parseCommand(input: string): Command {
    return parseCommand(input);
  }

  isDebugCommand(input: string): boolean {
    return isDebugCommand(input);
  }

  getHelpText(): string {
    return getHelpText();
  }
}
