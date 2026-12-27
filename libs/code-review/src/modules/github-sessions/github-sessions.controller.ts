import { Req, Res } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Request, Response } from 'express';
import type { Person } from '@/access/access.service';
import { CurrentPerson } from '@/access/person.guard';
import {
  closeGitHubSession,
  createGitHubSession,
  finishGitHubSession,
  GITHUB_CALLBACK,
  GITHUB_SESSIONS,
  startGitHubSession,
} from '@/modules/github-sessions/github-sessions.docs';
import type { Redirect } from '@/modules/github-sessions/github-sessions.interfaces';
import { GitHubSessionsService } from '@/modules/github-sessions/github-sessions.service';

function redirect(response: Response, status: number, { location, cookie }: Redirect): void {
  response.setHeader('Set-Cookie', cookie);
  response.setHeader('Cache-Control', 'no-store');
  response.redirect(status, location);
}

@UnavailableActions({
  item: '/current',
  list: 'Sessions are not listed: a token only knows about itself.',
  get: 'Who is signed in is at GET /api/v2/people/me.',
  update: 'A session is not renewed: sign in with GitHub again.',
})
@ApiResource(GITHUB_SESSIONS)
export class GitHubSessionsController {
  constructor(private readonly sessions: GitHubSessionsService) {}

  @ApiEndpoint(startGitHubSession)
  start(@Input() { query }: InputOf<typeof startGitHubSession>, @Res() response: Response): void {
    redirect(response, 302, this.sessions.start(query.nonce, query.returnTo));
  }

  @ApiEndpoint(createGitHubSession)
  create(@Input() { body }: InputOf<typeof createGitHubSession>) {
    return this.sessions.redeem(body.ticket, body.nonce);
  }

  @ApiEndpoint(closeGitHubSession)
  close(@CurrentPerson() person: Person) {
    return this.sessions.close(person.session.sessionId);
  }
}

@ApiResource(GITHUB_CALLBACK)
export class GitHubCallbackController {
  constructor(private readonly sessions: GitHubSessionsService) {}

  @ApiEndpoint(finishGitHubSession)
  async finish(@Input() { query }: InputOf<typeof finishGitHubSession>, @Req() request: Request, @Res() response: Response): Promise<void> {
    redirect(response, 303, await this.sessions.finish(query, request.headers.cookie));
  }
}
