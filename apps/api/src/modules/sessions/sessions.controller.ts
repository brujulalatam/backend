import { Req } from '@nestjs/common';
import { ApiEndpoint, type ApiRequest, ApiResource, bearerToken, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { closeSession, createChallenge, createSession, refreshSession, SESSIONS } from '@/modules/sessions/sessions.docs';
import { SessionsService } from '@/modules/sessions/sessions.service';

@UnavailableActions({
  list: 'Sessions are not listed: the server only remembers the ones that were closed.',
  get: 'A session cannot be read: what it says is in its own token.',
  update: 'A session does not change: renew it with POST /api/v2/sessions/refresh.',
  item: '/current',
})
@ApiResource(SESSIONS)
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @ApiEndpoint(createChallenge)
  challenge(@Input() { body }: InputOf<typeof createChallenge>, @Req() request: ApiRequest) {
    return this.sessions.challenge(body.wallet, body.audience ?? request.header('origin') ?? '');
  }

  @ApiEndpoint(createSession)
  create(@Input() { body }: InputOf<typeof createSession>) {
    return this.sessions.start(body);
  }

  @ApiEndpoint(refreshSession)
  refresh(@Input() { body }: InputOf<typeof refreshSession>) {
    return this.sessions.renew(body.refresh_token);
  }

  @ApiEndpoint(closeSession)
  close(@Req() request: ApiRequest) {
    return this.sessions.close(bearerToken(request));
  }
}
